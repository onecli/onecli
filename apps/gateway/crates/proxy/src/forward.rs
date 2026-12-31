//! HTTP request forwarding: send requests upstream, apply injection/policy rules,
//! stream responses back, and intercept auth failures for unconnected apps.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use futures_util::StreamExt;
use http_body_util::{BodyExt, Either};
use hyper::body::Bytes;
use hyper::header::HeaderName;
use hyper::{Request, Response, StatusCode};
use tracing::{info, warn};

use crate::connect::{unlisted_app_for, withheld_for, OutOfSession, PolicyEngineExt as _};
use approval::hold::HoldOutcome;
use approval::{ApprovalStore, PendingApproval, APPROVAL_TIMEOUT_SECS};
use cache::CacheStore;
use common::service_ref::ServiceRef;
use inject::default_interceptions;
use policy::PolicyDecision;

use super::approval_enrich;
use super::hooks;
use super::kept;
use super::mitm::ResolvedRules;
use super::response;
use context::ProxyContext;

// ── Header filtering ────────────────────────────────────────────────────

/// Hop-by-hop headers that should never be forwarded in either direction.
const HOP_BY_HOP_HEADERS: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
];

/// Returns true if a request header should be forwarded to the upstream server.
///
/// Strips hop-by-hop headers plus `host` (set by the upstream URL) and
/// `content-length` (recalculated by reqwest from the body). The WebSocket
/// lane passes on what this passes plus its handshake headers.
pub(crate) fn is_forwarded_request_header(name: &HeaderName) -> bool {
    let s = name.as_str();
    if s == "host" || s == "content-length" || s == crate::connect::SERVICE_ID_HEADER {
        return false;
    }
    // The agent's batch-grouping headers are for OneCLI only: never leak
    // them to the upstream API, whether the request is held or allowed.
    if approval::BATCH_HEADERS.contains(&s) {
        return false;
    }
    // Names the waiting call this one replaces, or asks not to be kept:
    // for OneCLI only.
    if s == crate::kept::REPLACES_HEADER || s == crate::kept::KEEP_HEADER {
        return false;
    }
    // What `onecli exec` says of the command a call belongs to: for OneCLI
    // only. A command's line is never sent to a service.
    if common::exec_run::HEADERS.contains(&s) {
        return false;
    }
    // The gateway's own AWS headers carry a stored credential's fields from
    // injection to the signing step. Only injection may set one: a role, an
    // external id or a key the agent sent is never signed with.
    if s.starts_with(INTERNAL_AWS_HEADER_PREFIX) {
        return false;
    }
    !HOP_BY_HOP_HEADERS.contains(&s)
}

/// Every header the AWS finalizers read starts with this (`apps`'
/// `credential_headers` for `aws` and `aws-role`).
const INTERNAL_AWS_HEADER_PREFIX: &str = "x-onecli-aws-";

/// Whether `headers` hold one of the gateway's own AWS headers. Injection
/// puts a stored AWS credential's fields there, its secret key included, and
/// only the signing step takes them off. A request that still holds one is
/// never sent: it would carry the credential itself, not a signature.
pub(crate) fn holds_internal_aws_header(headers: &hyper::HeaderMap) -> bool {
    headers
        .keys()
        .any(|name| name.as_str().starts_with(INTERNAL_AWS_HEADER_PREFIX))
}

/// Returns true if a response header should be forwarded back to the client.
///
/// Strips hop-by-hop headers, and the gateway's own decision, error and
/// approval headers: only an answer the gateway made may carry them (agents
/// trust them, act on the `url` of a `no_service` answer, and collect a
/// kept call by its approval id), so the API called can never pass one off
/// as the gateway's. `content-length` is preserved: it is required for HEAD
/// responses and correct HTTP/1.1 framing.
fn is_forwarded_response_header(name: &HeaderName) -> bool {
    let s = name.as_str();
    s != response::DECISION_HEADER
        && s != response::ERROR_HEADER
        && s != response::APPROVAL_ID_HEADER
        && !HOP_BY_HOP_HEADERS.contains(&s)
}

/// The header names a message's own `Connection` header lists. Those are
/// hop-by-hop for that message (RFC 9110 7.6.1) just like the fixed list, so
/// they are never passed on. Lowercased, empty tokens dropped.
fn connection_listed(headers: &hyper::HeaderMap) -> Vec<String> {
    headers
        .get_all(hyper::header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|token| token.trim().to_ascii_lowercase())
        .filter(|token| !token.is_empty())
        .collect()
}

/// The headers of `from` that go on: those `keep` passes, less any name its
/// `Connection` header lists.
pub(crate) fn forwarded_headers(
    from: &hyper::HeaderMap,
    keep: fn(&HeaderName) -> bool,
) -> impl Iterator<Item = (&HeaderName, &hyper::header::HeaderValue)> {
    let listed = connection_listed(from);
    from.iter()
        .filter(move |(name, _)| keep(name) && !listed.iter().any(|l| l == name.as_str()))
}

/// Request headers an approver never sees on the approval card: credentials
/// and session cookies are not the approver's to read.
const CARD_REDACTED_HEADERS: &[&str] = &[
    "authorization",
    "x-api-key",
    "cookie",
    "proxy-authorization",
];

/// The request headers shown on an approval card, credentials removed.
fn card_headers(headers: &hyper::HeaderMap) -> HashMap<String, String> {
    headers
        .iter()
        .filter(|(name, _)| !CARD_REDACTED_HEADERS.contains(&name.as_str()))
        .map(|(n, v)| (n.to_string(), v.to_str().unwrap_or_default().to_string()))
        .collect()
}

/// Split `value` on every `sep` byte that lies OUTSIDE a double-quoted string.
/// `WWW-Authenticate` uses commas both between challenges AND between the
/// auth-params of one challenge, and realm/scope values are quoted and may
/// themselves contain commas — so a naive split is wrong. Returns borrowed
/// slices (no allocation).
///
/// `sep` is a `u8` and MUST be ASCII: the scan compares raw bytes, so both the
/// separator and the `"` toggle only ever match single ASCII bytes. Because
/// ASCII bytes never occur inside a multibyte UTF-8 sequence, every split index
/// lands on a char boundary — the slices are always valid. (A non-ASCII `sep`
/// would match a continuation byte and slice mid-codepoint; the debug assert
/// pins the contract.)
fn split_outside_quotes(value: &str, sep: u8) -> impl Iterator<Item = &str> {
    debug_assert!(
        sep.is_ascii() && sep != b'"',
        "sep must be a non-quote ASCII byte"
    );
    let mut in_quotes = false;
    let mut start = 0usize;
    let mut done = false;
    let bytes = value.as_bytes();
    std::iter::from_fn(move || {
        if done {
            return None;
        }
        let mut i = start;
        while i < bytes.len() {
            let b = bytes[i];
            if b == b'"' {
                in_quotes = !in_quotes;
            } else if b == sep && !in_quotes {
                let seg = &value[start..i];
                start = i + 1;
                return Some(seg);
            }
            i += 1;
        }
        done = true;
        Some(&value[start..])
    })
}

/// True when `value` is an absolute `http(s)` URL with a non-empty host — the
/// shape a container/OCI registry (or any OAuth2 token-exchange) uses for the
/// `realm` that the client resolves anonymously to mint a token. A bare label
/// realm (`realm="OpenAI API"`, `realm="Stripe"`) is deliberately NOT a URL.
fn is_absolute_http_url(value: &str) -> bool {
    let v = value.trim();
    let bytes = v.as_bytes();
    // Compare the scheme on bytes (ASCII, case-insensitive) so we never slice a
    // str on a non-char-boundary; "http(s)://" is pure ASCII, so the resulting
    // index is always a valid boundary.
    let scheme_len = if bytes.len() >= 8 && bytes[..8].eq_ignore_ascii_case(b"https://") {
        8
    } else if bytes.len() >= 7 && bytes[..7].eq_ignore_ascii_case(b"http://") {
        7
    } else {
        return false;
    };
    // Require a non-empty host before any path/query/fragment.
    v[scheme_len..]
        .split(['/', '?', '#'])
        .next()
        .is_some_and(|host| !host.is_empty())
}

/// True when one `WWW-Authenticate` header value carries a **`Bearer`**
/// challenge whose own `realm` param is an absolute `http(s)` URL.
///
/// Parses the RFC 9110 `1#challenge` grammar: comma-separated (outside quotes),
/// where each `challenge = auth-scheme [ 1*SP #auth-param ]`. A segment is a
/// *continuation* auth-param when its leading token is followed (after optional
/// BWS) by `=` — `auth-param = token BWS "=" BWS ( token / quoted-string )`;
/// otherwise its leading token is a new auth-scheme. The realm is matched to
/// the scheme of ITS OWN challenge — so a `Basic` challenge with a URL-shaped
/// realm does NOT match, a `realm=` nested inside another param's quoted value
/// does NOT match (only the param whose NAME is `realm`), and
/// `Basic …, Bearer realm="https://…"` on one line DOES (including a
/// `realm ="…"` continuation with BWS before the `=`).
fn value_has_bearer_url_realm(value: &str) -> bool {
    let mut current_is_bearer = false;
    for segment in split_outside_quotes(value, b',') {
        let seg = segment.trim();
        if seg.is_empty() {
            continue;
        }
        // Leading token = up to the first whitespace or `=`. The segment is a
        // continuation param when, after that token, the next non-space char is
        // `=` (`name = value`, BWS allowed); otherwise the token is a new
        // auth-scheme and the remainder is its first auth-param.
        let token_end = seg
            .find(|c: char| c.is_ascii_whitespace() || c == '=')
            .unwrap_or(seg.len());
        let leading_token = &seg[..token_end];
        let after_token = seg[token_end..].trim_start();
        let param = if after_token.starts_with('=') {
            // continuation param of the current challenge (the whole segment)
            seg
        } else {
            // new challenge: leading_token is the auth-scheme, remainder is its
            // first auth-param (may be empty for a bare scheme)
            current_is_bearer = leading_token.eq_ignore_ascii_case("bearer");
            after_token
        };
        if current_is_bearer && param_is_url_realm(param) {
            return true;
        }
    }
    false
}

/// True when a single auth-param is `realm=<absolute http(s) URL>` (name
/// case-insensitive; value quoted-string or bare token). Only the param whose
/// NAME is exactly `realm` is considered.
fn param_is_url_realm(param: &str) -> bool {
    let Some((name, raw)) = param.trim().split_once('=') else {
        return false;
    };
    if !name.trim().eq_ignore_ascii_case("realm") {
        return false;
    }
    let value = raw.trim();
    // Strip surrounding quotes if present (quoted-string) — take up to the
    // closing quote; else take the bare token up to the next whitespace.
    let value = if let Some(inner) = value.strip_prefix('"') {
        inner.split_once('"').map_or(inner, |(v, _)| v)
    } else {
        value.split_whitespace().next().unwrap_or(value)
    };
    is_absolute_http_url(value)
}

/// True when the upstream 401/403 carries a `Bearer` `WWW-Authenticate`
/// challenge whose `realm` is an absolute `http(s)` URL — i.e. a container
/// registry / OAuth2 token-exchange the client resolves ITSELF (the anonymous
/// Docker Registry v2 token dance, or its own creds). In that case the gateway
/// must forward the real 401 so the client can complete auth, NOT hijack it
/// with the `no_service` nudge (which would strip the challenge and
/// break every `podman pull` / `docker pull` of a public image).
///
/// Deliberately narrow: `Basic`, a label-realm `Bearer` (`realm="OpenAI API"`),
/// an `error=`-only / `authorization_uri=` challenge (Azure), and a header-less
/// 401 all fail this and keep the nudge — for those there is no anonymous flow
/// to break, so the nudge is the correct UX.
fn upstream_offers_anonymous_token_challenge(headers: &hyper::HeaderMap) -> bool {
    headers
        .get_all(hyper::header::WWW_AUTHENTICATE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(value_has_bearer_url_realm)
}

/// True when an upstream refusal is a web page for a person to read, not an
/// API's answer about a missing key: a Cloudflare challenge (`cf-mitigated:
/// challenge`, which Cloudflare sets on every challenge page whatever was
/// requested), or an HTML document (a bot wall, a sign-in page). No key in
/// the vault gets an agent past either, so the `no_service` nudge would send
/// a person to add one for nothing. An answer in JSON or plain text fails
/// this and keeps the nudge.
fn upstream_answered_a_web_page(headers: &hyper::HeaderMap) -> bool {
    let challenged = headers
        .get_all("cf-mitigated")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|v| v.trim().eq_ignore_ascii_case("challenge"));
    // The media type alone: `text/html; charset=utf-8` is HTML, and
    // `text/html-sandboxed` is not.
    let html = headers
        .get(hyper::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|ct| ct.split(';').next())
        .map(str::trim)
        .is_some_and(|media_type| {
            media_type.eq_ignore_ascii_case("text/html")
                || media_type.eq_ignore_ascii_case("application/xhtml+xml")
        });
    challenged || html
}

/// Why an uncredentialed refusal from a host no app is known for reaches the
/// client as the upstream sent it, instead of the `no_service` nudge. Read by
/// the 401/403 path and the auth-shaped 400 path alike, so the two keep the
/// same answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeptAnswer {
    /// A registry / OAuth2 token challenge the client completes itself
    /// ([`upstream_offers_anonymous_token_challenge`]).
    TokenChallenge,
    /// A page for a person, which no key gets past
    /// ([`upstream_answered_a_web_page`]).
    WebPage,
}

impl KeptAnswer {
    /// The reason the refusal's `headers` give, or `None` when the nudge is
    /// the right answer.
    fn of(headers: &hyper::HeaderMap) -> Option<Self> {
        if upstream_offers_anonymous_token_challenge(headers) {
            Some(Self::TokenChallenge)
        } else if upstream_answered_a_web_page(headers) {
            Some(Self::WebPage)
        } else {
            None
        }
    }

    /// The `reason` of the log line that records the pass-through.
    const fn as_str(self) -> &'static str {
        match self {
            Self::TokenChallenge => "registry/token-exchange challenge",
            Self::WebPage => "web page",
        }
    }
}

/// Returns true if the request declares a `Content-Length` no larger than `max`.
/// Absent or oversized `Content-Length` ⇒ false, so the request is left to
/// forward normally rather than buffered for a default-interception check.
fn content_length_at_most(headers: &hyper::HeaderMap, max: usize) -> bool {
    headers
        .get(hyper::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok())
        .is_some_and(|n| n <= max)
}

/// Whether a call that stops for a person can be kept: stored whole, its
/// agent answered at once, and sent by the gateway when a person approves.
/// Not git or a model call, whose clients cannot act on that answer and
/// send again by themselves. Not a call whose answer carries a secret: the
/// answer would be stored. Not one that declares a larger body than is
/// kept. Such a call is held on its connection instead.
///
/// A call that can be kept is also one the session may already have kept,
/// so this is what decides whether it is looked for among them. Its agent
/// asking for it not to be kept ([`kept::KEEP_HEADER`]) is not read here:
/// that decides how a new call waits, never whether a call is new.
fn can_be_kept(
    method: &hyper::Method,
    path: &str,
    host: &str,
    policy_host: &str,
    has_injections: bool,
    injection_rules: &[inject::InjectionRule],
    headers: &hyper::HeaderMap,
) -> bool {
    common::git::smart_http(method.as_str(), path).is_none()
        && common::git::lfs(path).is_none()
        && !policy::is_llm_host(host)
        && super::llm_chain::sent_key(injection_rules, path).is_none()
        && policy_engine::secret_read(policy_host, path, has_injections).is_none()
        && (!headers.contains_key(hyper::header::CONTENT_LENGTH)
            || content_length_at_most(headers, kept::BODY_MAX))
}

/// The start of a request body read off its stream, with the stream it came
/// from: enough to show a person what the request carries, or the whole of
/// a small body, without losing a byte of what is sent on.
struct BodyStart {
    chunks: Vec<Bytes>,
    /// Whether the body ended within what was read.
    ended: bool,
    rest: std::pin::Pin<Box<http_body_util::BodyDataStream<reqwest::Body>>>,
}

impl BodyStart {
    /// Read `body` until `limit` bytes are in hand or it ends.
    async fn read(body: reqwest::Body, limit: usize) -> Result<Self> {
        let mut rest = Box::pin(http_body_util::BodyDataStream::new(body));
        let mut chunks: Vec<Bytes> = Vec::new();
        let mut len: usize = 0;
        let mut ended = false;
        while len < limit {
            match rest.next().await {
                Some(Ok(data)) => {
                    len += data.len();
                    chunks.push(data);
                }
                Some(Err(e)) => {
                    return Err(anyhow::anyhow!("reading request body for preview: {e}"));
                }
                None => {
                    ended = true;
                    break;
                }
            }
        }
        Ok(Self {
            chunks,
            ended,
            rest,
        })
    }

    /// How many bytes were read.
    fn len(&self) -> usize {
        self.chunks.iter().map(Bytes::len).sum()
    }

    /// The first `limit` bytes of what was read.
    fn prefix(&self, limit: usize) -> Vec<u8> {
        let mut buf = Vec::with_capacity(self.len().min(limit));
        for chunk in &self.chunks {
            let take = (limit - buf.len()).min(chunk.len());
            buf.extend_from_slice(&chunk[..take]);
            if buf.len() >= limit {
                break;
            }
        }
        buf
    }

    /// The whole body, when it ended within what was read and is no larger
    /// than `max`.
    fn whole(&self, max: usize) -> Option<Vec<u8>> {
        let len = self.len();
        (self.ended && len <= max).then(|| self.prefix(len))
    }

    /// The body again, to send on: what was read, then the rest.
    fn into_body(self) -> reqwest::Body {
        let read = futures_util::stream::iter(self.chunks.into_iter().map(Ok::<_, std::io::Error>));
        let rest = self
            .rest
            .map(|r| r.map_err(|e| std::io::Error::other(e.to_string())));
        reqwest::Body::wrap_stream(read.chain(rest))
    }
}

// ── Request forwarding ──────────────────────────────────────────────────

/// How much of a body the approval card reads when it must read it whole: a
/// bulk change (Salesforce's 200-record cap with long values) or a new Flow
/// version (see [`summary::reads_whole_body`]). Bounded, held only for the
/// approval.
const BULK_BODY_PEEK: usize = 512 * 1024;

/// How much of a possible multi-file upload (a Salesforce sObject
/// Collections create, see [`summary::may_upload_files`]) the card reads:
/// each record carries a whole file as base64, so a real batch is
/// megabytes. A longer batch is still forwarded whole; its card lists the
/// files this much holds and says the rest was not read. The bytes read
/// wait with the request (they are forwarded once approved); the card's
/// own copy of them is freed before the wait.
const FILE_UPLOAD_BODY_PEEK: usize = 10 * 1024 * 1024;

/// Maximum response body to buffer when checking if a 400 is auth-related.
/// Auth error messages are small JSON; no need to scan large bodies.
const AUTH_CHECK_BODY_LIMIT: usize = 8192;

/// Maximum request body we'll buffer to evaluate a default interception.
/// OAuth refresh bodies are tiny; this only guards against pathological inputs.
const MAX_DEFAULT_INTERCEPT_BODY: usize = 64 * 1024;

/// Default bound on the wait for upstream *response headers*.
///
/// Deliberately generous: this is a containment backstop against an operation
/// that will never make progress, not a latency budget. The gateway fronts LLM
/// and API providers whose non-streaming responses can legitimately hold
/// headers for minutes, and the same wait also covers connecting and writing a
/// large request body upstream. A tight bound would fail slow-but-healthy
/// requests.
const DEFAULT_UPSTREAM_HEADER_TIMEOUT: Duration = Duration::from_secs(300);

/// Parse `GATEWAY_UPSTREAM_HEADER_TIMEOUT_SECS` into the header deadline.
///
/// Zero would mean "expire immediately", which no operator means by it; treat
/// it — like anything unparsable — as unset rather than as a gateway that 504s
/// every request.
fn parse_upstream_header_timeout(raw: Option<&str>) -> Duration {
    raw.and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|secs| *secs > 0)
        .map(Duration::from_secs)
        .unwrap_or(DEFAULT_UPSTREAM_HEADER_TIMEOUT)
}

/// The bound applied to the wait for upstream response headers.
///
/// Read once: the deadline is a deployment-wide property, and re-reading it
/// per request would let a mid-flight environment change apply to some
/// requests and not others. Module-scoped so tests can pin it without
/// mutating process environment (which would race other tests' env reads).
static UPSTREAM_HEADER_TIMEOUT: std::sync::OnceLock<Duration> = std::sync::OnceLock::new();

/// The bound applied to the wait for upstream response headers, from
/// `GATEWAY_UPSTREAM_HEADER_TIMEOUT_SECS` (whole seconds).
fn upstream_header_timeout() -> Duration {
    *UPSTREAM_HEADER_TIMEOUT.get_or_init(|| {
        parse_upstream_header_timeout(
            std::env::var("GATEWAY_UPSTREAM_HEADER_TIMEOUT_SECS")
                .ok()
                .as_deref(),
        )
    })
}

/// Mint any deferred credentials and fold their rules into the request's
/// injection set. Called once the request is allowed — see
/// [`crate::connect::PendingInjection`] (this crate's `connect`).
///
/// The merge is re-run rather than appended to: `merge_injection_rules` encodes
/// which rule wins when a secret and an app both cover a host, and appending
/// would silently hand that contest to the app.
///
/// A credential that cannot be resolved BLOCKS. The decision was made on the
/// premise that one would be injected, so forwarding the request bare would
/// send it upstream with less authority than the policy assumed — and read to
/// the agent as an inexplicable upstream 401.
///
/// KNOWN GAP: this runs before the manual-approval wait, and before the
/// `pre_forward` refusal (the Dropbox guard) and the usage meter's. The
/// meter needs `injection_count`, so the ordering is forced. A request denied at any
/// of those points has therefore already minted. Closing it would mean moving
/// header injection past the approval hold, which changes what `pre_forward`
/// inspects for every request — more risk than the case is worth. Requests
/// blocked by POLICY, the ones that matter, never reach here.
// The Err is a full ready-to-send refusal Response (~152 bytes); boxed so the
// hot Ok path moves a pointer-sized Result instead of one sized for the cold
// refusal arm (clippy::result_large_err under -D warnings since Rust 1.98).
pub async fn materialize_injections<'a>(
    rules: &'a ResolvedRules,
    engine: &crate::connect::PolicyEngine,
    cache: &dyn CacheStore,
    method: &str,
    path: &str,
) -> std::result::Result<Cow<'a, [inject::InjectionRule]>, Box<Response<hooks::ForwardResponseBody>>>
{
    // Nothing deferred (every request without a narrowed credential) borrows the
    // rules as they are — this sits on the hot path, so it must not allocate.
    if rules.pending_injections.is_empty() {
        return Ok(Cow::Borrowed(&rules.injection_rules));
    }
    let mut app_rules = Vec::new();
    for pending in &rules.pending_injections {
        match engine.materialize_pending(pending, cache).await {
            Ok(minted) => app_rules.extend(minted),
            Err(crate::connect::TokenFailure::NeedsReconnect) => {
                warn!(
                    connection_id = %pending.conn.id,
                    provider = %pending.conn.provider,
                    %method,
                    path = %super::log_redact::redact_for_log(path),
                    "connection needs reconnect; the allowed request was not forwarded"
                );
                return Err(Box::new(response::service_needs_reconnect(
                    &crate::connect::ServiceChoice::from_row(&pending.conn),
                    Some(pending.workspace_id.as_str()),
                )));
            }
            Err(crate::connect::TokenFailure::Unavailable) => {
                warn!(
                    connection_id = %pending.conn.id,
                    provider = %pending.conn.provider,
                    %method,
                    path = %super::log_redact::redact_for_log(path),
                    "could not resolve the connection's credential after the request was allowed"
                );
                return Err(Box::new(response::json_error(
                    StatusCode::BAD_GATEWAY,
                    serde_json::json!({
                        "error": response::ERROR_CREDENTIAL_UNAVAILABLE,
                        "message": format!(
                            "OneCLI could not obtain a credential for the {} service, \
                             so the request was not forwarded.",
                            pending.conn.provider
                        ),
                    }),
                )));
            }
        }
    }
    Ok(Cow::Owned(inject::merge_injection_rules(
        app_rules,
        rules.injection_rules.clone(),
    )))
}

/// Forward a single HTTP request to the real upstream server and stream the response back.
///
/// Both request and response bodies are streamed — no full buffering in memory.
/// This is critical for SSE (Server-Sent Events) and large payloads.
///
/// The flow:
/// 1. Check policy rules (block/rate-limit → 403/429)
/// 2. Apply injection rules to request headers
/// 3. Send to upstream
/// 4. If no credentials were injected and upstream returns 401/403, check if the
///    host belongs to a known app → return an actionable error for the agent
/// 5. Stream response back to client
///
/// For `ManualApproval`, the request stops for a person. A call that can be
/// kept (`kept`) is stored whole and its agent answered at once: the gateway
/// sends it itself when a person approves. One that cannot is held on its
/// connection as before: the gateway peeks a bounded prefix of the body
/// ([`summary::BODY_PEEK`]) to build a human-readable approval summary and a
/// redacted preview, then chains it back with the remaining stream for
/// forwarding, so the body stays in the TCP pipe during the approval wait.
#[allow(clippy::too_many_arguments)]
pub async fn forward_request<B: RequestBody>(
    req: Request<B>,
    host: &str,
    // The original, pre-rewrite host the live policy rules were assembled from —
    // the host policy must match against. Differs from `host` only when an app
    // rewrites the upstream to a provider-specific site; `host` stays the actual
    // forward target (URL, `is_llm_host`, interception).
    policy_host: &str,
    scheme: &str,
    http_client: reqwest::Client,
    rules: &ResolvedRules,
    cache: &dyn CacheStore,
    proxy_ctx: &ProxyContext,
    approval_store: &Arc<dyn ApprovalStore>,
    engine: &crate::connect::PolicyEngine,
    // Where the request came in, or the approval it goes out with (`kept`).
    entry: kept::Entry<'_>,
) -> Result<Response<hooks::ForwardResponseBody>> {
    forward_request_metered(
        req,
        host,
        policy_host,
        scheme,
        http_client,
        rules,
        cache,
        proxy_ctx,
        approval_store,
        engine,
        entry,
        context::hooks::usage_meter(),
        &crate::connect::FromDatabase,
    )
    .await
}

/// A request body the pipeline reads and sends on: a connection's own for a
/// request an agent just made, a stored one for a kept call the gateway
/// sends itself.
pub trait RequestBody:
    hyper::body::Body<Data = Bytes, Error: std::error::Error + Send + Sync + 'static>
    + Send
    + Sync
    + 'static
{
}

impl<B> RequestBody for B where
    B: hyper::body::Body<Data = Bytes, Error: std::error::Error + Send + Sync + 'static>
        + Send
        + Sync
        + 'static
{
}

/// [`forward_request`] with the usage meter and the release check passed
/// in: the build's own on the request path, a test's in a test.
#[allow(clippy::too_many_arguments)]
async fn forward_request_metered<B: RequestBody>(
    req: Request<B>,
    host: &str,
    policy_host: &str,
    scheme: &str,
    http_client: reqwest::Client,
    rules: &ResolvedRules,
    cache: &dyn CacheStore,
    proxy_ctx: &ProxyContext,
    approval_store: &Arc<dyn ApprovalStore>,
    engine: &crate::connect::PolicyEngine,
    entry: kept::Entry<'_>,
    meter: &dyn context::hooks::UsageMeter,
    release: &dyn crate::connect::ReleaseCheck,
) -> Result<Response<hooks::ForwardResponseBody>> {
    let start = std::time::Instant::now();
    let method = req.method().clone();
    let path = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    // The URL as log lines show it: credential-looking query values masked
    // (`log_redact`). Nothing below sends it: the work reads the raw `path`,
    // and `upstream_url` (which also gains any injected query secret) is
    // built from it and never logged.
    let url = format!(
        "{scheme}://{host}{}",
        super::log_redact::redact_for_log(&path)
    );
    // Read before anything wraps the body: a request without one is the only
    // kind a stale-token refusal may resend (see `stale_token`).
    let has_body = !hyper::body::Body::is_end_stream(req.body());

    // What became of a kept call a person approved, for whoever sends it:
    // it must know a call that never reached the service (approving again
    // may send it) from one that may have run (never sent again).
    let note = |sent: kept::Sent| {
        if let kept::Entry::Approved(approved) = entry {
            approved.note(sent);
        }
    };

    // Destination guard, IP-literal half: an IP host never reaches the DNS
    // resolver, so it is judged here — before approval, injection or anything
    // else can act on a request that must not leave. Named hosts are judged at
    // resolution (`egress::GuardedResolver`), mapped to the same 403 at send.
    // Every refusal is recorded: nothing was dialed, so the normal telemetry
    // further down never runs for it.
    let refuse_destination = |refusal: &super::egress::GuardRefusal| {
        // A lookup that got no answer in time says nothing of where the
        // call goes, and the next one may answer: a kept call a person
        // approved waits again. A destination that is not allowed is
        // refused for good.
        note(match refusal {
            super::egress::GuardRefusal::LookupTimedOut(_) => kept::Sent::NeverReached,
            super::egress::GuardRefusal::NotAllowed(_) => kept::Sent::No,
        });
        if let Some(explained) = mismatch_for_timed_out_lookup(
            rules,
            proxy_ctx,
            policy_host,
            method.as_str(),
            &path,
            start,
            refusal,
        ) {
            return explained;
        }
        // A lookup that timed out was already logged where the limit ran out.
        if let super::egress::GuardRefusal::NotAllowed(refused) = refusal {
            warn!(method = %method, url = %url, host = %refused.host, "egress guard: refused non-public destination");
        }
        hooks::record_destination_refused(proxy_ctx, host, method.as_str(), &path, refusal);
        response::guard_refusal(refusal)
    };
    if let Err(refusal) = super::egress::check_url(super::egress::policy(), &url) {
        return Ok(refuse_destination(&refusal.into()));
    }
    // The gateway's own data stores are refused whatever the allowlist says.
    // The resolver never learns the port, so the check runs here, by port.
    let default_port = if scheme == "https" { 443 } else { 80 };
    if let Err(refusal) = super::egress::check_own_store(host, default_port).await {
        return Ok(refuse_destination(&refusal));
    }
    // Behind an operator's environment proxy the proxy resolves the target,
    // bypassing the guarded resolver — so judge the name here instead.
    if super::egress::env_proxy_configured() {
        if let Err(refusal) = super::egress::check_host_via_proxy(host).await {
            return Ok(refuse_destination(&refusal));
        }
    }

    // Everything below judges the request line. A request asking the upstream
    // to run another method (`?_HttpMethod=DELETE`, `X-HTTP-Method-Override`)
    // could be judged as one method and run as another, so it is refused
    // before any rule is consulted or any credential is minted.
    if let Some(resp) =
        super::method_override::refuse(proxy_ctx, host, &method, &path, req.headers())
    {
        return Ok(resp);
    }
    // For the same reason, a path that services read as different endpoints.
    if let Some(resp) = super::request_path::refuse(proxy_ctx, host, &method, &path) {
        return Ok(resp);
    }

    // An access limit that allows nothing reaches nothing, so refuse before anything can
    // hand out or mint a credential — ahead of the token interception below,
    // which would otherwise serve the connection's access token straight to the
    // client and bypass every later check.
    if let Some(resp) = hooks::refuse_empty_scope(rules, proxy_ctx, host, method.as_str(), &path) {
        warn!(method = %method, url = %url, "access limit allows nothing, request denied");
        return Ok(resp);
    }

    // Token endpoint interception: when a client SDK tries to refresh its
    // own OAuth token through the proxy, serve the cached access token from
    // the stored app connection instead of forwarding dummy credentials.
    // Interception targets are defined per-provider in the app registry.
    if let Some(ref intercept) = rules.intercept_token {
        if apps::is_intercept_target(common::util::strip_port(host), &path)
            && method == hyper::Method::POST
        {
            // A call answered here is answered at once and never kept. So a
            // kept call that would be answered here now was kept before its
            // session had this connection: a person approved a call to the
            // service, not this token, and the token would be stored as
            // the call's answer.
            if let kept::Entry::Approved(approved) = entry {
                warn!(method = %method, url = %url, approval_id = %approved.approval_id, "approved before its session had the connection whose token would answer it; request not sent");
                return Ok(response::approval_no_longer_valid(&approved.approval_id));
            }
            info!(
                method = %method,
                url = %url,
                "token endpoint intercepted — serving cached token"
            );
            let body = serde_json::json!({
                "access_token": intercept.access_token.expose(),
                "expires_in": intercept.expires_in,
                "token_type": "Bearer",
            });
            return Ok(response::json(StatusCode::OK, body));
        }
    }

    // Default interceptions: gateway-authored responses for predefined endpoints
    // (e.g. Codex's onecli-managed OAuth refresh), independent of any connected
    // secret or app. Cheap host/path/method pre-match for every request; only a
    // matched, small request gets its body buffered and inspected below.
    let default_intercept_shape =
        default_interceptions::match_target(common::util::strip_port(host), &path, &method);
    // A request with this shape that the synthetic handler DECLINES is a real
    // OAuth token exchange (e.g. a fresh `codex login` authorization-code
    // grant). Its upstream response — success or failure — is part of the
    // client's own auth protocol and must reach it verbatim: hijacking a
    // failed exchange with the credential nudge would tell the agent to vault
    // a secret for the token endpoint, the exact wrong action.
    let is_real_oauth_exchange = default_intercept_shape.is_some();
    let default_target = default_intercept_shape
        .filter(|_| content_length_at_most(req.headers(), MAX_DEFAULT_INTERCEPT_BODY));

    // Buffer the request body for condition matching, when the request guard needs
    // to inspect it (e.g. Dropbox folder scoping reads the JSON body), or for a
    // matched default interception. `needs_body_buffer` is host-narrowed:
    // only requests a body-needing rule could actually match get buffered, so
    // unrelated large-bodied traffic (LLM calls, telemetry, uploads) skips the
    // buffer entirely. A Git LFS batch (small JSON) is read too: its body says
    // whether it is part of an approved clone (`git_ops`). In OSS, the
    // predicates return false → zero overhead unless a default interception
    // or an LFS batch matched.
    let (condition_buffer, req) =
        if policy_engine::needs_body_buffer(&rules.policy_rules_v2, policy_host, &path)
            || hooks::needs_request_body(rules, host, method.as_str(), &path)
            || super::git_ops::reads_body(
                method.as_str(),
                &path,
                req.headers()
                    .get(hyper::header::CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.parse().ok()),
            )
        {
            let (parts, incoming) = req.into_parts();
            let (buf, fwd_body) =
                policy::condition_match::prepare_body(incoming, method.as_str(), &url).await?;
            (Some(buf), hyper::Request::from_parts(parts, fwd_body))
        } else if default_target.is_some() {
            // OSS-safe: fully buffer the known-small body, keeping the bytes for both
            // the interception check and (if it declines) forwarding.
            let (parts, incoming) = req.into_parts();
            let bytes = incoming
                .collect()
                .await
                .context("buffering request body for default interception")?
                .to_bytes();
            let req = hyper::Request::from_parts(parts, reqwest::Body::from(bytes.clone()));
            (
                Some(policy::BufferedBody {
                    bytes: bytes.to_vec(),
                    truncated: false,
                }),
                req,
            )
        } else {
            (None, req.map(reqwest::Body::wrap))
        };

    // Answer a matched default interception before any forwarding. A handler that
    // declines (e.g. a real refresh token) falls through to normal forwarding.
    if let Some(target) = default_target {
        if let Some(synth) = target.handle(
            condition_buffer
                .as_ref()
                .map(|b| b.bytes.as_slice())
                .unwrap_or(&[]),
        ) {
            info!(method = %method, url = %url, "default interception — serving synthetic response");
            return Ok(response::json(synth.status, synth.body));
        }
    }

    let has_injections = rules.injects();
    // The secrets this request carries, from the same rules and path filter
    // the injection below applies (materializing adds app rules only, so the
    // secret set it applies is this one).
    let injected_secrets = inject::secrets_on_path(&rules.injection_rules, &path);
    let injected_secret_ids: Vec<String> = injected_secrets
        .iter()
        .map(|secret| secret.id.clone())
        .collect();

    // Reachable-apps pre-check (DB-free: the set was resolved at
    // connect). Governs ONLY identifiable app providers, so raw/unknown hosts and
    // the LLM host are structurally never blocked (the enforce-deny carve). "Open"
    // orgs / OSS / enforcement-off resolve to unrestricted → a no-op here.
    // Matches on `policy_host` (pre-rewrite + port-stripped — the host the
    // provider registry knows), NOT the port-bearing / possibly-rewritten `host`,
    // which would silently identify no provider and never block.
    if let Some(provider) =
        context::hooks::app_access().refused_provider(policy_host, &path, &rules.reachable_apps)
    {
        info!(method = %method, host = %policy_host, provider = %provider, "app unavailable to workspace — refusing request");
        return Ok(context::hooks::app_access().refusal(
            &provider,
            method.as_str(),
            &path,
            policy_host,
        ));
    }

    // ── A call its session already has kept ────────────────────────
    // What an agent says of a call OneCLI keeps for it comes before any rule
    // judges the call it says it with. A rule is met by the kept call, when
    // it is sent: a call that already went out is never told as blocked, or
    // as over a limit, by a rule that changed after, and reading its answer
    // uses nothing of an allowance.
    let limit_relied_on = rules
        .access_limit
        .as_ref()
        .filter(|_| context::hooks::request_scope().relies_on_an_earlier_check(host, &path));
    let kept_as = kept::Decided::with(
        has_injections,
        rules.winning_connection().as_ref(),
        &injected_secrets,
    )
    .under(limit_relied_on.cloned());
    let req = match (
        entry,
        proxy_ctx.organization_id.as_deref(),
        proxy_ctx.workspace_id.as_deref(),
        proxy_ctx.session_id.as_deref(),
    ) {
        (kept::Entry::Agent(origin), Some(org_id), Some(workspace_id), Some(session_id)) => {
            // A call that names a call of its session as replaced withdraws
            // it: one that waits is cancelled, and the kept answer of a read
            // is dropped, so this call is sent anew. An id that is neither
            // is ignored.
            let replaced = req
                .headers()
                .get(kept::REPLACES_HEADER)
                .and_then(|value| value.to_str().ok())
                .map(str::trim);
            if let Some(replaced) = replaced {
                let cancelled = kept::cancel(
                    &**approval_store,
                    &engine.pool,
                    org_id,
                    workspace_id,
                    session_id,
                    replaced,
                )
                .await;
                // Named only once the store knew it: until then it is
                // whatever the agent sent.
                match cancelled {
                    kept::Cancel::Now => {
                        info!(method = %method, url = %url, approval_id = %replaced, "a waiting call was replaced by this one");
                    }
                    kept::Cancel::Dropped => {
                        info!(method = %method, url = %url, approval_id = %replaced, "the kept answer of a read was replaced by this call");
                    }
                    // The call it names waits on, beside this one. A person
                    // sees both.
                    kept::Cancel::Unrecorded => {
                        warn!(method = %method, url = %url, approval_id = %replaced, "the call this one replaces was not withdrawn");
                    }
                    // The answer it names is read again still, and this may
                    // be the very call that reads it: its agent asked for a
                    // new send, so it never gets the old answer in its place.
                    kept::Cancel::Undropped => {
                        warn!(method = %method, url = %url, approval_id = %replaced, "the kept answer this call replaces was not dropped; request not sent");
                        return Ok(response::approval_store_unavailable());
                    }
                    // It may be such an answer, or a call that waits: the
                    // store could not say, so nothing takes its place yet.
                    kept::Cancel::Unread => {
                        warn!(method = %method, url = %url, approval_id = %replaced, "the call this one replaces could not be read; request not sent");
                        return Ok(response::approval_store_unavailable());
                    }
                    kept::Cancel::Already | kept::Cancel::NotFound | kept::Cancel::Conflict => {}
                }
            }
            // The same call again is answered by where the kept one
            // stands, and never sent beside it: it would run twice. Only a
            // call that could have been kept, of a session that may have
            // one, is looked at: every other call goes on with its body
            // unread. The session's own rules are enough to tell: nothing
            // deferred is minted for a call that may yet be refused.
            if can_be_kept(
                &method,
                &path,
                host,
                policy_host,
                has_injections,
                &rules.injection_rules,
                req.headers(),
            ) && approval_store
                .may_have_calls(org_id, workspace_id, session_id)
                .await
            {
                let (parts, body) = req.into_parts();
                let start = BodyStart::read(body, kept::BODY_MAX + 1).await?;
                // A body larger than is kept is no kept call's.
                if let Some(whole) = start.whole(kept::BODY_MAX) {
                    let fingerprint = kept::Call::of(
                        origin,
                        scheme,
                        &method,
                        &path,
                        &parts.headers,
                        whole,
                        kept_as.clone(),
                    )
                    .fingerprint(session_id);
                    // Never git's nor a secret read's: neither can be kept.
                    let command = super::command::of(
                        &origin,
                        &parts.headers,
                        &kept_as,
                        super::command::reads(policy_host, method.as_str(), &path, None),
                    );
                    if let Some(resp) = kept::answer_as_kept(
                        &**approval_store,
                        &engine.crypto,
                        proxy_ctx,
                        &fingerprint,
                        &kept_as,
                        command.as_ref(),
                    )
                    .await
                    {
                        return Ok(resp);
                    }
                }
                Request::from_parts(parts, start.into_body())
            } else {
                req
            }
        }
        _ => req,
    };

    // The first-match engine over the published `policy_rules` is authoritative.
    // `policy_host` is the pre-rewrite rule-match host; `is_llm_host(host)` is the
    // effective host for the deny-default carve.
    let (decision, matched_rule) = policy_engine::evaluate(
        proxy_ctx,
        policy_host,
        method.as_str(),
        &path,
        policy::ConditionBody::from_buffered(condition_buffer.as_ref()),
        has_injections,
        policy::is_llm_host(host),
        rules.winning_connection_id.as_deref(),
        &injected_secret_ids,
        cache,
        &rules.policy_rules_v2,
    )
    .await;

    // ── Early return for block / rate-limit / default-deny (no body needed) ───
    // Decided before anything was forwarded, so the recorded latency is the
    // policy evaluation's and nothing injected.
    let refused = |status: StatusCode, decision: telemetry::core::RequestDecision| {
        if let Some(mut meta) = hooks::request_meta(
            proxy_ctx,
            host,
            method.as_str(),
            &path,
            status.as_u16(),
            start.elapsed().as_millis() as u32,
        ) {
            meta.decision = Some(decision);
            meta.matched_rule = matched_rule.clone();
            telemetry::on_request(meta.into_event());
        }
    };
    match &decision {
        PolicyDecision::BlockedByDefaultPolicy => {
            warn!(method = %method, url = %url, "BLOCKED by default deny policy");
            refused(
                StatusCode::FORBIDDEN,
                telemetry::core::RequestDecision::BlockedByDefaultPolicy,
            );
            return Ok(response::blocked_by_default_policy(
                method.as_str(),
                &path,
                host,
                proxy_ctx.session_id.as_deref(),
                proxy_ctx.workspace_id.as_deref(),
            ));
        }
        PolicyDecision::Blocked { rule_name } => {
            warn!(method = %method, url = %url, rule = %rule_name, "BLOCKED by policy rule");
            refused(
                StatusCode::FORBIDDEN,
                telemetry::core::RequestDecision::Blocked {
                    rule_name: rule_name.clone(),
                },
            );
            return Ok(response::blocked_by_policy(
                method.as_str(),
                &path,
                rule_name,
                proxy_ctx.session_id.as_deref(),
                proxy_ctx.workspace_id.as_deref(),
            ));
        }
        PolicyDecision::RateLimited {
            rule_name,
            limit,
            window,
            retry_after_secs,
        } => {
            warn!(method = %method, url = %url, rule = %rule_name, limit, window, "RATE LIMITED by policy rule");
            refused(
                StatusCode::TOO_MANY_REQUESTS,
                telemetry::core::RequestDecision::RateLimited {
                    rule_name: rule_name.clone(),
                },
            );
            return Ok(response::rate_limited(*limit, window, *retry_after_secs));
        }
        _ => {}
    }

    // A kept call a person approved goes out only with the services it was
    // approved with, at the credential each had then. Decided here, before
    // anything is minted for it: a person never approves a call for one
    // account and has it run with another. One that goes on from an earlier
    // call and does not say what it reaches also needs the limit it was kept
    // under: the check below cannot tell that it is outside a new one.
    if let kept::Entry::Approved(approved) = entry {
        if !approved.decided.may_go_out_as(&kept_as) {
            warn!(method = %method, url = %url, approval_id = %approved.approval_id, "approved with other services, or under another limit, than it would go out with now; request not sent");
            return Ok(response::approval_no_longer_valid(&approved.approval_id));
        }
    }

    // ── git: one approval for a clone, a fetch or a push ───────────
    // A request a rule would hold goes without a hold when it is a push's
    // ref discovery that a clone would read without asking, or part of a
    // clone or fetch a person just approved (see `git_ops`). Everything
    // above (a block, a rate limit) still stands.
    let whole_body = condition_buffer
        .as_ref()
        .filter(|b| !b.truncated)
        .map(|b| b.bytes.as_slice());
    let git_pass = match &decision {
        PolicyDecision::ManualApproval { .. } => {
            super::git_ops::pass(
                cache,
                proxy_ctx,
                &super::git_answer::remote_url(scheme, host),
                // A grant covers only the service its approval was for.
                &kept_as.credential(),
                method.as_str(),
                &path,
                whole_body,
                |read_path| {
                    policy_engine::preview(
                        proxy_ctx,
                        policy_host,
                        "GET",
                        read_path,
                        has_injections,
                        policy::is_llm_host(host),
                        rules.winning_connection_id.as_deref(),
                        &inject::secret_ids_on_path(&rules.injection_rules, read_path),
                        &rules.policy_rules_v2,
                    )
                },
            )
            .await
        }
        _ => None,
    };
    // `granted`: the approval a request goes under without being held.
    let (decision, matched_rule, granted) = match git_pass {
        Some(super::git_ops::Pass::RefDiscovery { rule }) => (PolicyDecision::Allow, rule, None),
        Some(super::git_ops::Pass::PushProbe) => (PolicyDecision::Allow, matched_rule, None),
        Some(super::git_ops::Pass::Granted(grant)) => {
            info!(method = %method, url = %url, approval_id = %grant.approval_id, "git read already approved");
            (PolicyDecision::Allow, matched_rule, Some(grant))
        }
        None => (decision, matched_rule, None),
    };

    // ── A command a person approved ────────────────────────────────
    // The command an agent's call belongs to, when `onecli exec` said one.
    // A call of it that a rule would hold goes without a hold when a person
    // approved the whole command and this is the run that approval is for
    // (see `command`). Everything above still stands (a block, a rate
    // limit), and so does what the same call already had kept.
    //
    // A request whose answer carries a secret has no command: a person sees
    // that one request, whatever command they approved, and it waits on its
    // connection for them as it always did.
    let returns_secret = policy_engine::secret_read(policy_host, &path, has_injections).is_some();
    // Whether `onecli exec` made the call, with a command to approve or not.
    let in_a_run = matches!(
        entry,
        kept::Entry::Agent(origin) if super::command::in_a_run(&origin, req.headers())
    );
    let command = match entry {
        kept::Entry::Agent(origin) if !returns_secret => super::command::of(
            &origin,
            req.headers(),
            &kept_as,
            super::command::reads(policy_host, method.as_str(), &path, whole_body),
        ),
        _ => None,
    };
    let command_pass = match (&decision, &command) {
        (PolicyDecision::ManualApproval { .. }, Some(command)) => {
            super::command::pass(&**approval_store, proxy_ctx, command).await
        }
        _ => None,
    };
    let (decision, granted) = match command_pass {
        Some(pass) => {
            info!(method = %method, url = %url, approval_id = %pass.approval_id, "command already approved");
            let grant = super::git_ops::ReadGrant {
                approval_id: pass.approval_id,
                triggered_at: pass.triggered_at,
                approved_by: pass.approved_by,
            };
            (PolicyDecision::Allow, Some(grant))
        }
        None => (decision, granted),
    };

    // ── Consume request (both ManualApproval and Allow) ────────────
    let (parts, body) = req.into_parts();

    let mut headers = agent_headers(&parts.headers);

    // Whether this request stops for a person: a rule asks, and it is not a
    // kept call a person already approved.
    let asks_a_person = matches!(&decision, PolicyDecision::ManualApproval { .. })
        && matches!(entry, kept::Entry::Agent(_));

    // Sanitize headers for approval metadata (BEFORE injection, so the
    // approver never sees real credentials). Only built for a request that
    // stops for a person.
    let sanitized_headers = asks_a_person.then(|| card_headers(&headers));

    // The request is allowed: mint any deferred credential now. Everything
    // above could have refused it, and a refused request must never cause a
    // live credential to be created upstream.
    let injection_rules =
        match materialize_injections(rules, engine, cache, method.as_str(), &path).await {
            Ok(rules) => rules,
            Err(resp) => return Ok(*resp),
        };

    // Apply injection rules. `upstream_path` may gain query-param secrets, so
    // it is never logged; log lines name the masked `url` instead.
    let mut upstream_path = path.clone();
    let (injection_count, service_refs) =
        inject::apply_injections_tracked(&mut headers, &mut upstream_path, &injection_rules);
    let upstream_url = format!("{scheme}://{host}{upstream_path}");

    // An unclaimed account sends only what carries its own credential, and
    // a counted number of those. Decided here, where what was added is
    // known, and before anything can hold, meter or send the request.
    if let Some(resp) = super::unclaimed::refuse(
        proxy_ctx,
        host,
        method.as_str(),
        &path,
        injection_count,
        cache,
    )
    .await
    {
        return Ok(resp);
    }

    if let Some(resp) = hooks::pre_forward(
        rules,
        proxy_ctx,
        host,
        method.as_str(),
        &path,
        &headers,
        condition_buffer.as_ref().map(|b| b.bytes.as_slice()),
    )
    .await
    {
        return Ok(resp);
    }

    // ── ManualApproval: prepare body, store, wait for decision ─────
    // Approval log_id + metadata are stored as locals so they can be
    // threaded to the telemetry section for the approved UPDATE.

    // The deciding user (for the approved-path telemetry below) is captured
    // here because the approve arm returns the body tuple, not the identity.
    // A request that goes under an approval it already has (a git read's, a
    // command's) carries that approval's person.
    let mut approval_approved_by: Option<String> =
        granted.as_ref().and_then(|g| g.approved_by.clone());
    // What the approved request's result is read with (see
    // `ApprovedResultTarget`): the app the request matched and its card
    // title, both already resolved for the card.
    let mut approval_result_shape: Option<(&'static str, String)> = None;
    // The matched app, resolved once for the card, and for the result of a
    // kept call a person approved.
    let matched_app = (asks_a_person || matches!(entry, kept::Entry::Approved(_)))
        .then(|| apps::provider_for_host_and_path(common::util::strip_port(host), &path))
        .flatten();
    // Where the call came in, when it is one the gateway can keep.
    let kept_origin = || match entry {
        kept::Entry::Agent(origin)
            if can_be_kept(
                &method,
                &path,
                host,
                policy_host,
                has_injections,
                &injection_rules,
                &parts.headers,
            ) =>
        {
            Some(origin)
        }
        _ => None,
    };
    // The call as it is kept, with its whole body.
    let kept_call_of = |origin: kept::Origin<'_>, body: Vec<u8>| {
        kept::Call::of(
            origin,
            scheme,
            &method,
            &path,
            &parts.headers,
            body,
            kept_as.clone(),
        )
    };
    let (forward_body, approval_log_id, approval_id_for_telemetry, approval_triggered_at) =
        if let kept::Entry::Approved(approved) = entry {
            // A person approved this very call, so no rule that asks stops
            // it again. Its log row is the one it opened when it was kept.
            info!(method = %method, url = %url, approval_id = %approved.approval_id, "APPROVED: sending the kept request");
            approval_approved_by = approved.approved_by.clone();
            approval_result_shape = approved
                .action
                .clone()
                .map(|action| (matched_app.map_or("", |(app, _)| app), action));
            (
                body,
                Some(approved.log_id.clone()),
                Some(approved.approval_id.clone()),
                Some(approved.triggered_at.clone()),
            )
        } else if let PolicyDecision::ManualApproval { rule_id } = &decision {
            info!(method = %method, url = %url, rule_id = %rule_id, "MANUAL APPROVAL required");

            // A request is held only for a known session of a known vault:
            // its approval and its watch are found by these ids.
            let (Some(workspace_id), Some(org_id), Some(session_id)) = (
                proxy_ctx.workspace_id.as_deref(),
                proxy_ctx.organization_id.as_deref(),
                proxy_ctx.session_id.as_deref(),
            ) else {
                warn!(url = %url, "manual approval requires an agent session");
                return Ok(response::approval_store_unavailable());
            };
            let session_name = proxy_ctx
                .session_name
                .as_deref()
                .unwrap_or("Unknown session");

            // Peek a bounded prefix of the body for the summary + preview, then
            // build the forwarding body. If condition buffering already captured
            // the body, reuse that buffer instead of peeking the stream again.
            // A bulk change of the matched app (one request for a list of
            // records) is read whole, up to its own cap, so the card can show
            // every record it changes: a cut body is never summarized as one.
            let peek_limit = match matched_app {
                Some((app, _)) if summary::may_upload_files(app, method.as_str(), &path) => {
                    FILE_UPLOAD_BODY_PEEK
                }
                Some((app, _)) if summary::reads_whole_body(app, method.as_str(), &path) => {
                    BULK_BODY_PEEK
                }
                _ => summary::BODY_PEEK,
            };
            // Where the call came in, when it can be kept: it is then read
            // whole, up to what is kept, to be stored and sent on approval.
            let kept_origin = kept_origin();
            // The connection's limit can change while the call waits, and the
            // new one is then checked against this call. A body that only
            // the new check reads was not buffered above, so it is kept here.
            let limit_can_read = rules.winning_connection_id.is_some()
                && context::hooks::request_scope().may_need_body(host, method.as_str(), &path);
            let (summary_bytes, fwd_body, kept_body, body_for_limit) = match &condition_buffer {
                // Body already buffered for condition matching — borrow its prefix
                // for the summary instead of copying it again.
                Some(buf) if kept_origin.is_none() => {
                    let take = buf.bytes.len().min(peek_limit);
                    (Cow::Borrowed(&buf.bytes[..take]), body, None, None)
                }
                _ => {
                    let for_limit = limit_can_read && condition_buffer.is_none();
                    let limit = if kept_origin.is_some() || for_limit {
                        peek_limit.max(kept::BODY_MAX + 1)
                    } else {
                        peek_limit
                    };
                    let start = BodyStart::read(body, limit).await?;
                    let whole = kept_origin.and_then(|_| start.whole(kept::BODY_MAX));
                    let for_limit = for_limit.then(|| start.whole(kept::BODY_MAX)).flatten();
                    (
                        Cow::Owned(start.prefix(peek_limit)),
                        start.into_body(),
                        whole,
                        for_limit,
                    )
                }
            };
            // The call as it is kept, and what makes it the same call when
            // it is sent again. One the session already had was answered
            // before the rules were asked, and one kept by another
            // connection since then is found where this one is stored.
            let kept_call = kept_origin.zip(kept_body).map(|(origin, body)| {
                let call = kept_call_of(origin, body);
                let fingerprint = call.fingerprint(session_id);
                (call, fingerprint)
            });

            // Resolve provider + content-type for the summarizer. Both degrade
            // gracefully: unknown provider → generic summary, no content-type →
            // best-effort sniffing. The summary/preview never embed raw base64 or
            // oversized JSON, so the approval card can't overflow a chat client.
            let (summary_provider, _) = matched_app.unwrap_or((host, host));
            let content_type = parts
                .headers
                .get(hyper::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok());
            let summary_body = (!summary_bytes.is_empty()).then_some(&*summary_bytes);
            let mut approval_summary = summary::summarize_request(
                summary_provider,
                method.as_str(),
                &path,
                content_type,
                summary_body,
            );
            // An answer that carries a secret says so, whichever rule (or the
            // gateway's own floor) held it.
            if let Some(why) = policy_engine::secret_read(policy_host, &path, has_injections) {
                approval_summary.push("Why it asks", why);
            }
            // Records the card names by id are linked and, where the agent
            // could read them itself, shown by name; the title then says
            // which record ("Update Contact Dana Reyes"). See `approval_enrich`
            // for the guards. A name read only ever rides the credential the
            // winning connection injected onto this request.
            let may_get = |probe_path: &str| {
                policy_engine::would_allow(
                    proxy_ctx,
                    policy_host,
                    "GET",
                    probe_path,
                    has_injections,
                    policy::is_llm_host(host),
                    rules.winning_connection_id.as_deref(),
                    &inject::secret_ids_on_path(&rules.injection_rules, probe_path),
                    &rules.policy_rules_v2,
                )
            };
            // The read carries the credential injection set on this request
            // (Authorization, or an app's own key header), never the agent's.
            let credential_headers = inject::injected_header_names(&injection_rules, &path);
            let enrich = approval_enrich::EnrichContext {
                http: &http_client,
                scheme,
                host,
                method: method.as_str(),
                path: &path,
                headers: &headers,
                credential_headers: &credential_headers,
                connection_id: rules
                    .winning_connection_id
                    .as_deref()
                    .filter(|_| injection_count > 0),
                cache,
                may_get: &may_get,
                body: summary_body,
            };
            let app = matched_app.map(|(provider, _)| provider);
            approval_enrich::enrich(&mut approval_summary, app, &enrich).await;
            // `body_preview` carries the rendered summary so consumers that only
            // read the legacy field still get a clean, bounded, human-readable
            // card instead of raw JSON/base64. The structured `summary` is sent
            // alongside for richer rendering.
            let body_preview = Some(approval_summary.render_text());
            approval_result_shape = Some((app.unwrap_or(""), approval_summary.action.clone()));
            let generic_card = approval_summary.is_generic();

            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let approval_id = uuid::Uuid::new_v4().to_string();

            let approval = PendingApproval {
                id: approval_id.clone(),
                organization_id: org_id.to_string(),
                workspace_id: workspace_id.to_string(),
                session_id: session_id.to_string(),
                session_name: session_name.to_string(),
                method: method.to_string(),
                scheme: scheme.to_string(),
                host: host.to_string(),
                path: path.clone(),
                headers: sanitized_headers.unwrap_or_default(),
                body_preview,
                summary: Some(approval_summary),
                raw_body: approval::RawBody::from_bytes(&summary_bytes),
                app: app.map(str::to_string),
                // Lossy, not `to_str`: a label in any language survives
                // (it is sanitized and rendered as text, never markup).
                batch: approval::ApprovalBatch::from_headers(|name| {
                    parts
                        .headers
                        .get(name)
                        .map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned())
                }),
                rule_id: matched_rule
                    .as_ref()
                    .and_then(policy::MatchedRule::workspace_logical_id),
                always_allow_tool: matched_rule
                    .as_ref()
                    .and_then(|m| m.always_allow_tool.clone()),
                kept: None,
                command,
                created_at: now,
                expires_at: now + APPROVAL_TIMEOUT_SECS,
            };
            let triggered_at = hooks::iso_now();
            let log_id = uuid::Uuid::new_v4().to_string();
            // The telemetry row for each step of this approval: the pending
            // INSERT carries no latency yet; a resolution carries the wait.
            let approval_meta = |status: u16, latency_ms: u32| {
                hooks::request_meta(proxy_ctx, host, method.as_str(), &path, status, latency_ms)
                    .map(|mut meta| {
                        hooks::attribute_to_connection(&mut meta, rules, injection_count);
                        meta
                    })
            };
            // Runs once the card is visible, kept or held: its pending row.
            let on_stored = |what: &'static str| {
                emit_approval_telemetry(
                    approval_meta(202, 0),
                    telemetry::core::RequestDecision::ApprovalPending {
                        approval_id: approval_id.clone(),
                        triggered_at: triggered_at.clone(),
                        generic_card,
                    },
                    Some(log_id.clone()),
                    None,
                    // The pending INSERT is what persists the column
                    // (approval resolution is an UPDATE that never
                    // writes it).
                    matched_rule.clone(),
                );
                info!(
                    url = %url,
                    approval_id = %approval_id,
                    session = %session_name,
                    injections = injection_count,
                    "{what}"
                );
            };

            // A call that can be kept is not held: it is stored whole, its
            // agent is answered now, and the gateway sends it when a person
            // approves (`kept`). Unless its agent asked for it not to be:
            // that one is held, as a call that cannot be kept is. It was
            // still looked for above: asking does not make it a new call.
            let asked_to_wait = kept::asks_not_to_be_kept(&parts.headers);
            let kept_call = kept_call.filter(|_| !asked_to_wait);
            // Why it waits on its connection, when it does: what its agent
            // is told if nobody answers.
            let why_held = response::Held::of(returns_secret, asked_to_wait, in_a_run);
            // What the call is told by when it was read whole and found no
            // room to be kept.
            let mut read_whole = None;
            if let Some((call, fingerprint)) = kept_call {
                let card = PendingApproval {
                    kept: Some(approval::kept::Kept {
                        fingerprint: fingerprint.clone(),
                        state: approval::kept::KeptState::Waiting,
                        log_id: log_id.clone(),
                        triggered_at: triggered_at.clone(),
                        unreachable: false,
                        command_only: false,
                    }),
                    expires_at: now + approval::kept::KEEP_SECS,
                    ..approval.clone()
                };
                let kept = kept::keep(&**approval_store, &engine.crypto, &card, &call, || {
                    on_stored("keeping request for approval");
                })
                .await;
                if let Some(resp) = kept {
                    return Ok(resp);
                }
                // Its organization has no room left in the store for it,
                // or the store has none: it is not kept, as a call that
                // cannot be kept is not.
                read_whole = Some(fingerprint);
            }

            // A refused push is told why in git's own protocol, which needs
            // the refs it pushes and how it asked to be answered.
            let held_push = super::git_answer::HeldPush::of(method.as_str(), &path, &summary_bytes);
            // The card's copy of the body (up to `FILE_UPLOAD_BODY_PEEK`) is
            // done with: free it before the wait, which can last minutes.
            drop(summary_bytes);

            // A call that is not kept, of a command: it is not held either.
            // Its card is stored with no call behind it and its agent is
            // answered now. A person approves the whole command, and the
            // command run again sends the call (`command`). Unless its
            // agent asked for it to wait: that one is held.
            let for_command = match (entry, &approval.command) {
                (kept::Entry::Agent(origin), Some(command)) if !asked_to_wait => {
                    Some((origin, command))
                }
                _ => None,
            };
            if let Some((origin, command)) = for_command {
                // A call that was read whole stays the call it is: sent
                // again, it is looked for as a kept call is, and finds this
                // card. One whose body was not read is told by all but its
                // body.
                let fingerprint = read_whole.unwrap_or_else(|| {
                    let call = kept_call_of(origin, Vec::new());
                    super::command::fingerprint(&call, session_id, command)
                });
                let card = PendingApproval {
                    kept: Some(approval::kept::Kept {
                        fingerprint,
                        state: approval::kept::KeptState::Waiting,
                        log_id: log_id.clone(),
                        triggered_at: triggered_at.clone(),
                        unreachable: false,
                        command_only: true,
                    }),
                    expires_at: now + approval::kept::KEEP_SECS,
                    ..approval.clone()
                };
                let stopped = kept::keep_for_command(
                    &**approval_store,
                    &engine.crypto,
                    &card,
                    &kept_as,
                    || {
                        on_stored("stopping request for its command's approval");
                    },
                )
                .await;
                if let Some(resp) = stopped {
                    return Ok(super::git_answer::refuse_unread(
                        held_push.as_ref(),
                        fwd_body,
                        resp,
                    )
                    .await);
                }
                // The store has no room for even its card: it is held.
            }

            let refused =
                |body, resp| super::git_answer::refuse_held(held_push.as_ref(), body, resp);

            // A refused hold UPDATEs the pending row with its outcome.
            let emit_denied = |status: u16, reason: &str, approved_by: Option<String>| {
                emit_approval_telemetry(
                    approval_meta(status, start.elapsed().as_millis() as u32),
                    telemetry::core::RequestDecision::ApprovalDenied {
                        approval_id: approval_id.clone(),
                        reason: reason.to_string(),
                        triggered_at: triggered_at.clone(),
                        resolved_at: hooks::iso_now(),
                        approved_by,
                    },
                    None,
                    Some(log_id.clone()),
                    matched_rule.clone(),
                );
            };

            // Why the session stopped, when that is what ends the hold.
            let stopped = std::sync::OnceLock::new();
            // The agent went away while it waited: its pending row closes
            // as cancelled, with the status it opened with. Queued behind
            // the row's own insert, so a call dropped right after it was
            // held still finds its row.
            let cancelled: approval::OnDropped = Box::new({
                let meta = approval_meta(202, 0);
                let (approval_id, triggered_at) = (approval_id.clone(), triggered_at.clone());
                let log_id = log_id.clone();
                move || {
                    emit_approval_telemetry(
                        meta.map(|mut meta| {
                            meta.latency_ms = start.elapsed().as_millis() as u32;
                            meta
                        }),
                        telemetry::core::RequestDecision::ApprovalCancelled {
                            approval_id,
                            triggered_at,
                            resolved_at: hooks::iso_now(),
                        },
                        None,
                        Some(log_id),
                        None,
                    );
                }
            });
            let held = approval::hold::hold(
                approval_store,
                &approval,
                Some(cancelled),
                async {
                    let why =
                        crate::connect::session_stopped(&engine.pool, org_id, session_id).await;
                    let _ = stopped.set(why);
                },
                || on_stored("holding request for approval"),
            )
            .await;

            match held {
                HoldOutcome::Approved {
                    approved_by,
                    command: whole_command,
                } => {
                    // The approval says this call may run. Whether the
                    // session may still make it is asked again, now.
                    let approved_with: Vec<ServiceRef> = rules
                        .winning_connection()
                        .into_iter()
                        .chain(injected_secrets.iter().map(|&secret| secret.clone()))
                        .collect();
                    let release = release
                        .release(
                            engine,
                            &crate::connect::HeldRequest {
                                proxy_ctx,
                                policy_host,
                                method: method.as_str(),
                                path: &path,
                                body: policy::ConditionBody::from_buffered(
                                    condition_buffer.as_ref(),
                                ),
                                has_injections,
                                is_llm_host: policy::is_llm_host(host),
                                winning_connection_id: rules.winning_connection_id.as_deref(),
                                injected_secret_ids: &injected_secret_ids,
                                approved_with: &approved_with,
                                limited: crate::connect::HeldLimit {
                                    limit: rules.access_limit.as_ref(),
                                    host,
                                    headers: Some(&headers),
                                    body: body_for_limit.as_deref(),
                                },
                            },
                        )
                        .await;
                    match release {
                        crate::connect::Release::Go => {}
                        crate::connect::Release::SessionOver => {
                            warn!(url = %url, approval_id = %approval_id, "approved after its session was over; request not forwarded");
                            emit_denied(401, crate::connect::Stopped::Over.reason(), approved_by);
                            return Ok(refused(fwd_body, response::session_over()).await);
                        }
                        crate::connect::Release::SessionPaused => {
                            warn!(url = %url, approval_id = %approval_id, "approved while its session is paused; request not forwarded");
                            emit_denied(401, crate::connect::Stopped::Paused.reason(), approved_by);
                            return Ok(refused(fwd_body, response::session_paused()).await);
                        }
                        crate::connect::Release::NoLongerAllowed => {
                            warn!(url = %url, approval_id = %approval_id, "approved after its service or permission was taken away; request not forwarded");
                            emit_denied(403, "no_longer_allowed", approved_by);
                            return Ok(refused(
                                fwd_body,
                                response::approval_no_longer_valid(&approval_id),
                            )
                            .await);
                        }
                        crate::connect::Release::Unavailable => {
                            warn!(url = %url, approval_id = %approval_id, "approved, but the session could not be checked; request not forwarded");
                            emit_denied(502, "release_check_unavailable", approved_by);
                            return Ok(refused(
                                fwd_body,
                                response::approval_wait_unavailable(&approval_id),
                            )
                            .await);
                        }
                    }
                    info!(url = %url, approval_id = %approval_id, "APPROVED — forwarding request");
                    // The rest of an approved clone or fetch goes without
                    // asking again. Approved with its command, it goes under
                    // that pass, which is for this run alone.
                    if !whole_command {
                        super::git_ops::grant_read(
                            cache,
                            proxy_ctx,
                            &super::git_answer::remote_url(scheme, host),
                            &kept_as.credential(),
                            method.as_str(),
                            &path,
                            whole_body,
                            &super::git_ops::ReadGrant {
                                approval_id: approval_id.clone(),
                                triggered_at: triggered_at.clone(),
                                approved_by: approved_by.clone(),
                            },
                        )
                        .await;
                    }
                    approval_approved_by = approved_by;
                    (
                        fwd_body,
                        Some(log_id),
                        Some(approval_id),
                        Some(triggered_at),
                    )
                }
                HoldOutcome::Rejected {
                    rejection,
                    decided_by,
                } => {
                    let reason = rejection.telemetry_reason();
                    warn!(url = %url, approval_id = %approval_id, reason, "MANUAL APPROVAL rejected");
                    emit_denied(403, reason, decided_by);
                    let answer = match rejection {
                        approval::hold::Rejection::Declined => {
                            response::manual_approval_denied(&approval_id, rejection)
                        }
                        // Nothing of a held call is left to answer later:
                        // its agent gets the page to bring its person to.
                        approval::hold::Rejection::Expired => response::approval_wait_expired(
                            &approval_id,
                            &super::links::approve(session_id, workspace_id),
                            why_held,
                        ),
                    };
                    return Ok(refused(fwd_body, answer).await);
                }
                HoldOutcome::Withdrawn => {
                    let why = stopped
                        .get()
                        .copied()
                        .unwrap_or(crate::connect::Stopped::Over);
                    let reason = why.reason();
                    warn!(url = %url, approval_id = %approval_id, reason, "session stopped while held; request let go");
                    emit_denied(401, reason, None);
                    return Ok(refused(fwd_body, response::session_stopped(why)).await);
                }
                HoldOutcome::StoreUnavailable => {
                    return Ok(refused(fwd_body, response::approval_store_unavailable()).await);
                }
                HoldOutcome::WaitFailed(error) => {
                    warn!(approval_id = %approval_id, %error, "approval wait failed; request not forwarded");
                    emit_denied(502, "approval_store_unavailable", None);
                    return Ok(refused(
                        fwd_body,
                        response::approval_wait_unavailable(&approval_id),
                    )
                    .await);
                }
                HoldOutcome::ShuttingDown => {
                    warn!(
                        url = %url,
                        approval_id = %approval_id,
                        "shutting down — releasing held request for retry"
                    );
                    emit_denied(503, "gateway_restarting", None);
                    return Ok(refused(fwd_body, response::gateway_restarting(&approval_id)).await);
                }
            }
        } else if let Some(grant) = granted {
            // Recorded as approved by the approval it went under: a row of
            // its own, since it was never held.
            (
                body,
                None,
                Some(grant.approval_id),
                Some(grant.triggered_at),
            )
        } else {
            (body, None, None, None)
        };

    // The request's manual-approval outcome, as the telemetry row records it
    // (`None` when no approval was involved): the card it waited on (its
    // pending row is updated in place), or the approval a git read was
    // already granted by (a row of its own). Built once per emission: the
    // meter's refusal, the guidance answers and the normal path all carry it.
    let approval_decision = || match (&approval_id_for_telemetry, &approval_triggered_at) {
        (Some(approval_id), Some(triggered_at)) => {
            // Every row built here is emitted, so the pipeline closes a kept
            // call's log row from here on, and its sender leaves it alone.
            if let kept::Entry::Approved(approved) = entry {
                approved.note_logged();
            }
            Some((
                approval_log_id.clone(),
                telemetry::core::RequestDecision::ApprovalApproved {
                    approval_id: approval_id.clone(),
                    triggered_at: triggered_at.clone(),
                    resolved_at: hooks::iso_now(),
                    approved_by: approval_approved_by.clone(),
                },
            ))
        }
        _ => None,
    };

    // A request that waited for an approval has a pending row: a refusal
    // after the wait closes it with the answer the agent got, as every other
    // exit after an approval does. It still reads "approved", which it was.
    let close_approval = |resp: &Response<hooks::ForwardResponseBody>| {
        if let Some((log_id, approved)) = approval_decision() {
            emit_approval_telemetry(
                hooks::request_meta(
                    proxy_ctx,
                    host,
                    method.as_str(),
                    &path,
                    resp.status().as_u16(),
                    start.elapsed().as_millis() as u32,
                ),
                approved,
                None,
                log_id,
                matched_rule.clone(),
            );
        }
    };

    // ── Usage meter: may this call be sent? ───────────────────────
    // Asked here, after every refusal above and after the approval wait, so
    // a request that is blocked, denied or left to time out is never
    // metered. Before the body transform and the signing below, which is
    // work (and for one signer a call of its own) for a request about to be
    // sent.
    if let Some(resp) = hooks::admit_call(meter, rules, proxy_ctx, host, injection_count).await {
        close_approval(&resp);
        return Ok(resp);
    }

    // ── Provider-specific body transformation ────────────────────
    let forward_body = match rules.body_transform {
        Some(apps::BodyTransform::GitHubCommitTrailer) => {
            if let (Some(session_name), Some(workspace_id)) = (
                proxy_ctx.session_name.as_deref(),
                proxy_ctx.workspace_id.as_deref(),
            ) {
                match super::transforms::github_commit_trailer::try_inject_trailer(
                    host,
                    &method,
                    &path,
                    forward_body,
                    session_name,
                    workspace_id,
                )
                .await
                {
                    Ok(body) => body,
                    Err(e) => {
                        warn!(
                            workspace_id = %workspace_id,
                            error = %e,
                            "commit trailer could not be added; request not sent"
                        );
                        let resp = response::commit_trailer_failed();
                        close_approval(&resp);
                        return Ok(resp);
                    }
                }
            } else {
                forward_body
            }
        }
        None => forward_body,
    };

    // ── Provider-specific request signing ─────────────────────────
    let finalizer = rules
        .finalizer
        .or_else(|| apps::finalizer_for_host(super::egress::split_authority(host, 0).0));
    let forward_body = match finalizer {
        Some(apps::RequestFinalizer::AwsSigV4) => {
            super::finalizers::aws_sigv4::finalize_request(
                host,
                method.as_str(),
                &upstream_path,
                &mut headers,
                forward_body,
            )
            .await?
        }
        Some(apps::RequestFinalizer::AwsAssumeRole) => {
            // A role is assumed only for a known session of a known vault.
            let (Some(organization_id), Some(workspace_id), Some(session_id)) = (
                proxy_ctx.organization_id.as_deref(),
                proxy_ctx.workspace_id.as_deref(),
                proxy_ctx.session_id.as_deref(),
            ) else {
                anyhow::bail!("no agent session to assume a role for");
            };
            super::finalizers::aws_sts::finalize_request(
                host,
                method.as_str(),
                &upstream_path,
                &mut headers,
                forward_body,
                super::finalizers::aws_sts::Caller {
                    organization_id,
                    workspace_id,
                    session_id,
                },
            )
            .await?
        }
        None => forward_body,
    };
    // A signer takes off the headers it signed with. Any left (a credential
    // it could not read whole, or one no signer serves) would go out as they
    // are, so the request is refused here instead, before anything is dialed.
    if holds_internal_aws_header(&headers) {
        warn!(method = %method, url = %url, "an internal AWS header was left after request signing, so the request was not sent");
        let resp = response::resolution_failed();
        close_approval(&resp);
        return Ok(resp);
    }

    // ── Forward to upstream ──────────────────────────────────────────
    // Every guidance answer below replaces the upstream response and returns
    // before the normal telemetry at the end of this function, so it records
    // its own row with the status the agent actually received. A request
    // that first passed a manual approval instead UPDATES that approval's row
    // with the final status (it still reads "approved"), as the normal path
    // would, rather than adding a second one.
    let guidance = |error: &str, resp: Response<hooks::ForwardResponseBody>| {
        if let Some(mut meta) = hooks::request_meta(
            proxy_ctx,
            host,
            method.as_str(),
            &path,
            resp.status().as_u16(),
            start.elapsed().as_millis() as u32,
        ) {
            meta.matched_rule = matched_rule.clone();
            // The request was really sent, without the skipped credential.
            meta.credential_unavailable = rules.credential_skipped;
            match approval_decision() {
                Some((log_id, approved)) => {
                    meta.existing_log_id = log_id;
                    meta.decision = Some(approved);
                    telemetry::on_request(meta.into_event());
                }
                None => hooks::record_needs_connection(meta, error),
            }
        }
        Ok(resp)
    };

    // A provider that recovers from a refused token (see `stale_token`) may
    // send this request a second time, so never a signed or transformed one,
    // whose headers and bytes are bound to the first send.
    let recoverable = super::stale_token::applies(rules, injection_count)
        .filter(|_| finalizer.is_none() && rules.body_transform.is_none());

    // A send that never reached the upstream (DNS, connect, TLS) is answered
    // here, so every lane that forwards gets the same typed 502 rather than
    // an error its caller may drop. A request to a host none of the agent's
    // host-bound connections serves is told the bound host instead.
    let undelivered = |e: reqwest::Error| {
        note(if e.is_connect() {
            kept::Sent::NeverReached
        } else {
            kept::Sent::NoAnswer
        });
        let closed = closed_during_handshake(&e);
        let error = send_failure(e, &url);
        warn!(method = %method, error = ?error, closed_during_handshake = closed, "upstream send failed");
        let hostname = common::util::strip_port(policy_host);
        match rules.host_mismatch.as_deref() {
            Some(connections) => {
                hooks::record_host_mismatch_failure(
                    proxy_ctx,
                    hostname,
                    method.as_str(),
                    &path,
                    start,
                );
                response::service_host_mismatch(hostname, &path, connections)
            }
            None => undelivered_response(closed, hostname),
        }
    };

    // What the agent is told when a send gets no answer: a send that never
    // reached the upstream (`undelivered`), one the destination guard
    // refused at resolution (the same answer and activity row as the
    // pre-send half), or one whose answer did not come in time. A request
    // that got no answer in time is deliberately NOT sent again: once it
    // has gone upstream its outcome is unknown, and a second send could
    // double an operation the upstream already performed. The pooled
    // connection the stall happened on is abandoned when the request
    // future drops, so it is not handed to a later request.
    let unanswered = |failure: Unanswered| match failure {
        Unanswered::Failed(e) => match super::egress::find_guard_refusal(&e) {
            // Refused before anything was dialed.
            Some(refusal) => refuse_destination(&refusal),
            None => undelivered(e),
        },
        Unanswered::TimedOut => {
            note(kept::Sent::NoAnswer);
            warn!(
                method = %method,
                url = %url,
                timeout_secs = upstream_header_timeout().as_secs(),
                "upstream did not send response headers before the deadline — failing without retry",
            );
            response::upstream_timeout()
        }
    };

    // A model call that goes with a key of a provider whose keys chain is
    // judged on its answer (`llm_chain`): a key refused for a reason of its
    // own rests, whether or not the request can move. The call keeps its
    // body to be sent again with the next key, when it has one to move to:
    // never a signed or transformed one, whose bytes are bound to the first
    // send, nor one too long or too slow to keep.
    let judged = super::llm_chain::sent_key(&injection_rules, &path)
        .filter(|_| super::llm_chain::is_model_call(&method, &path))
        .cloned();
    let (forward_body, kept_body) = match judged {
        Some(_)
            if !rules.llm_fallbacks.is_empty()
                && finalizer.is_none()
                && rules.body_transform.is_none() =>
        {
            super::llm_chain::keep_body(forward_body, &parts.headers).await?
        }
        _ => (forward_body, None),
    };

    let upstream =
        request_upstream(&http_client, &method, &upstream_url, &headers).body(forward_body);
    note(kept::Sent::Yes);
    let upstream_resp = match send_upstream(upstream).await {
        Ok(resp) => resp,
        Err(failure) => return Ok(unanswered(failure)),
    };

    // The upstream answered, with whatever status: the credential was used,
    // so the call is metered. Once, here, before the stale-token resend
    // below, so a request sent twice is one call. Every path that returned
    // above (a refused destination, a failed connect, no answer in time) is
    // not metered. The id is made here by the gateway and is the meter's
    // alone: nothing the agent sends can set or repeat it.
    hooks::record_call(
        meter,
        rules,
        proxy_ctx,
        injection_count,
        &uuid::Uuid::new_v4().to_string(),
    );

    // The provider refused the access token the gateway injected, though its
    // stored expiry had not passed (Salesforce ends tokens with the org's
    // session timeout). Replace it, and send a request without a body again
    // with the new one. The refusal means the provider performed nothing, so
    // the second send cannot double an operation.
    let upstream_resp = match recoverable {
        Some(target) if upstream_resp.status() == StatusCode::UNAUTHORIZED => {
            let first_status = upstream_resp.status();
            let first_version = upstream_resp.version();
            let first_headers = upstream_resp.headers().clone();
            let mut stream: UpstreamStream = Box::pin(upstream_resp.bytes_stream());
            let head = super::body::read_head(&mut stream, super::stale_token::BODY_LIMIT)
                .await
                .context("reading the 401 body")?;

            let recovery = match (
                super::stale_token::injected_bearer(&headers, &parts.headers),
                proxy_ctx.organization_id.as_deref(),
                proxy_ctx.workspace_id.as_deref(),
            ) {
                (Some(rejected), Some(organization_id), Some(workspace_id))
                    if super::stale_token::is_stale(target.config, &first_headers, &head) =>
                {
                    super::stale_token::recover(
                        engine,
                        cache,
                        target,
                        rejected,
                        organization_id,
                        workspace_id,
                    )
                    .await
                }
                _ => super::stale_token::Recovery::Unavailable,
            };

            let refreshed = match recovery {
                super::stale_token::Recovery::Token(token) => Some(token),
                // A refresh cannot fix this refusal: the agent gets the
                // reconnect answer (with the link its chat card renders)
                // instead of the provider's raw 401, so it asks the user
                // rather than retrying.
                super::stale_token::Recovery::Reconnect => {
                    let connection = super::connect::ServiceChoice::for_connection(
                        target.connection_id,
                        target.provider,
                        rules.connection_label.clone(),
                    );
                    info!(method = %method, url = %url, connection_id = %target.connection_id, "refusal no refresh fixes; answering service_needs_reconnect");
                    return guidance(
                        response::ERROR_SERVICE_NEEDS_RECONNECT,
                        response::service_needs_reconnect(
                            &connection,
                            proxy_ctx.workspace_id.as_deref(),
                        ),
                    );
                }
                super::stale_token::Recovery::Unavailable => None,
            };

            match refreshed.filter(|_| !has_body) {
                Some(access_token) => {
                    let value =
                        hyper::header::HeaderValue::from_str(&format!("Bearer {access_token}"))
                            .context("refreshed token is not a valid header value")?;
                    headers.insert(hyper::header::AUTHORIZATION, value);
                    let retry = request_upstream(&http_client, &method, &upstream_url, &headers);
                    info!(method = %method, url = %url, "resending with the refreshed token");
                    match send_upstream(retry).await {
                        Ok(resp) => resp,
                        Err(failure) => return Ok(unanswered(failure)),
                    }
                }
                // Forward the provider's 401 byte for byte: the head read
                // above, then whatever was not read.
                None => super::body::response_with_head(
                    first_status,
                    first_version,
                    first_headers,
                    head.bytes,
                    stream,
                ),
            }
        }
        _ => upstream_resp,
    };

    // The provider refused the request's LLM key for a reason of the key's
    // own: the request is sent again with the next key of its vault's chain,
    // before a byte of the answer reaches the agent (`llm_chain`). The key
    // that was refused rests. Each refused try is a row of its own; the call
    // was metered once, above.
    let mut upstream_resp = upstream_resp;
    let mut injection_rules = injection_rules;
    let (mut injection_count, mut service_refs) = (injection_count, service_refs);
    let mut fallbacks = rules.llm_fallbacks.iter();
    // The keys that refused this request for a reason of its own: they rest
    // nothing, and a move a person must approve passes them over.
    let mut passed = Vec::new();
    let mut sent = judged;
    let mut tried_at = start;
    while let Some(sent_rule) = sent.take() {
        let Some(key) = sent_rule.llm.as_ref() else {
            break;
        };
        let (verdict, resp) =
            super::llm_chain::judge_answer(key, upstream_resp, std::time::SystemTime::now())
                .await?;
        upstream_resp = resp;
        let super::llm_chain::Verdict::MovesOn(refusal) = verdict else {
            break;
        };
        let reason = refusal.as_str();
        match (refusal, proxy_ctx.organization_id.as_deref()) {
            (super::llm_chain::Refusal::Rests(rest, why), Some(organization_id)) => {
                super::llm_chain::rest(
                    cache,
                    organization_id,
                    &sent_rule,
                    rest,
                    why,
                    std::time::SystemTime::now(),
                )
                .await;
            }
            (super::llm_chain::Refusal::Rests(..), None) => {}
            _ => passed.push(key.id.clone()),
        }
        let (Some(body), Some(next)) = (
            kept_body.as_ref(),
            fallbacks.next().and_then(|rule| rule.llm.as_ref()),
        ) else {
            info!(method = %method, url = %url, key_id = %key.id, reason, "LLM key refused, and the request does not move");
            break;
        };
        // Read again: a person may have changed the session while the first
        // key answered.
        let Some((next, now)) =
            super::llm_chain::held_now(engine, cache, proxy_ctx, policy_host, next, &path).await
        else {
            info!(method = %method, url = %url, key_id = %key.id, reason, "LLM key refused, and the session no longer holds the next one");
            break;
        };
        let next_rules = super::llm_chain::swap_key(&injection_rules, &sent_rule, &next);
        let next_secret_ids = inject::secret_ids_on_path(&next_rules, &path);
        // The rest of what it carries goes again only while the session
        // still holds it: a custom key or an app taken out while the first
        // key answered stops the move, as it stops an approved call at its
        // release.
        if !super::connect::still_carried(
            &now,
            &path,
            &next_secret_ids,
            rules.winning_connection_id.as_deref(),
        ) {
            info!(method = %method, url = %url, key_id = %key.id, reason, "LLM key refused, and the session no longer holds a service the request carries");
            break;
        }
        if scheme == "http" && !inject::cleartext_allowed(&next_rules, [], false) {
            info!(method = %method, url = %url, key_id = %key.id, reason, "LLM key refused, and the next one is not allowed over plain http");
            break;
        }
        // The next key goes on only where the rules as they are now let the
        // request out, read without counting: the first send took its count
        // of a rate limit, and this is the same call. A block saved while
        // the first key answered stops the move. So does a rule that asks a
        // person, unless a person already approved this call: the request
        // is held as a new one when the agent sends it again. Both checks
        // read the whole body kept for the retry: a rule saved meanwhile
        // may read a body the first send had no rule to buffer.
        let whole = policy::ConditionBody::Full(body);
        let ask = match policy_engine::preview_with_body(
            proxy_ctx,
            policy_host,
            method.as_str(),
            &path,
            whole,
            true,
            policy::is_llm_host(host),
            rules.winning_connection_id.as_deref(),
            &next_secret_ids,
            &now.policy_rules_v2,
        )
        .0
        {
            policy_engine::PreviewDecision::Blocked { .. }
            | policy_engine::PreviewDecision::BlockedByDefault => {
                info!(method = %method, url = %url, key_id = %key.id, reason, "LLM key refused, and the rules refuse the request now");
                break;
            }
            policy_engine::PreviewDecision::NeedsApproval { .. } => {
                approval_id_for_telemetry.is_none()
            }
            policy_engine::PreviewDecision::Allow
            | policy_engine::PreviewDecision::AllowWithinLimit { .. } => false,
        };
        // The next key's own permission decides too, whatever a person
        // approved: they approved the call with the key it went with. A key
        // a person approves calls for stops the move: the agent gets the
        // refusal, and its retry starts at that key, held as any request.
        let permission = match policy_engine::carried_services_permission(
            proxy_ctx,
            policy_host,
            method.as_str(),
            &path,
            policy::is_llm_host(host),
            rules.winning_connection_id.as_deref(),
            &next_secret_ids,
            &now.policy_rules_v2,
            whole,
        ) {
            policy_engine::CarriedPermission::Allow if ask => policy_engine::CarriedPermission::Ask,
            permission => permission,
        };
        match permission {
            policy_engine::CarriedPermission::Allow => {}
            policy_engine::CarriedPermission::Ask => {
                if let (Some(organization_id), Some(session_id)) = (
                    proxy_ctx.organization_id.as_deref(),
                    proxy_ctx.session_id.as_deref(),
                ) {
                    if !passed.is_empty() {
                        super::llm_chain::pass_over(
                            cache,
                            organization_id,
                            session_id,
                            std::mem::take(&mut passed),
                            std::time::SystemTime::now(),
                        )
                        .await;
                    }
                }
                info!(method = %method, url = %url, key_id = %key.id, reason, "LLM key refused, and the next one asks a person");
                break;
            }
            policy_engine::CarriedPermission::Refuse => {
                info!(method = %method, url = %url, key_id = %key.id, reason, "LLM key refused, and the next one is not allowed");
                break;
            }
        }
        info!(method = %method, url = %url, key_id = %key.id, reason, "LLM key refused; moving to the next");

        // The refused try: what its refusal drops, and a row of its own.
        let status = upstream_resp.status();
        let tried_refs = std::mem::take(&mut service_refs);
        super::source_refresh::after_response(
            status,
            &rules.source_values,
            &tried_refs,
            engine,
            cache,
            proxy_ctx,
            policy_host,
        )
        .await;
        if let Some(mut meta) = hooks::request_meta(
            proxy_ctx,
            host,
            method.as_str(),
            &path,
            status.as_u16(),
            tried_at.elapsed().as_millis() as u32,
        ) {
            meta.injection_count = injection_count as u16;
            meta.injected = injection_count > 0;
            meta.service_refs = tried_refs;
            hooks::attribute_to_connection(&mut meta, rules, injection_count);
            meta.matched_rule = matched_rule.clone();
            telemetry::on_request(meta.into_event());
        }

        // Sent again from the agent's own headers, with the next key on.
        let mut next_headers = agent_headers(&parts.headers);
        let mut next_path = path.clone();
        (injection_count, service_refs) =
            inject::apply_injections_tracked(&mut next_headers, &mut next_path, &next_rules);
        // Each send of an unclaimed account counts, the next try included.
        if let Some(resp) = super::unclaimed::refuse(
            proxy_ctx,
            host,
            method.as_str(),
            &path,
            injection_count,
            cache,
        )
        .await
        {
            return Ok(resp);
        }
        let retry = request_upstream(
            &http_client,
            &method,
            &format!("{scheme}://{host}{next_path}"),
            &next_headers,
        )
        .body(body.clone());
        tried_at = std::time::Instant::now();
        upstream_resp = match send_upstream(retry).await {
            Ok(resp) => resp,
            Err(failure) => return Ok(unanswered(failure)),
        };
        sent = Some(next);
        injection_rules = Cow::Owned(next_rules);
    }

    let status = upstream_resp.status();
    let resp_headers = upstream_resp.headers().clone();
    super::source_refresh::after_response(
        status,
        &rules.source_values,
        &service_refs,
        engine,
        cache,
        proxy_ctx,
        policy_host,
    )
    .await;

    // git asks for a password when it is answered 401, and an agent has
    // none to give. When the server refused the credential the gateway put
    // on a git request, say which service needs reconnecting, or which
    // custom key needs a new value, instead (`refused_credential`).
    if status == StatusCode::UNAUTHORIZED
        && injection_count > 0
        && common::git::smart_http(method.as_str(), &path).is_some()
    {
        match refused_credential(&service_refs, &injection_rules, rules) {
            Some(Refused::Connection { id, provider }) => {
                let connection = super::connect::ServiceChoice::for_connection(
                    id,
                    provider,
                    rules.connection_label.clone(),
                );
                info!(method = %method, url = %url, connection_id = %id, "git credential refused upstream; answering service_needs_reconnect");
                return guidance(
                    response::ERROR_SERVICE_NEEDS_RECONNECT,
                    response::service_needs_reconnect(
                        &connection,
                        proxy_ctx.workspace_id.as_deref(),
                    ),
                );
            }
            Some(Refused::Key(key)) => {
                info!(method = %method, url = %url, secret_id = %key.id, "git key refused upstream; answering service_needs_reconnect");
                return guidance(
                    response::ERROR_SERVICE_NEEDS_RECONNECT,
                    response::key_needs_replacing(key, proxy_ctx.workspace_id.as_deref()),
                );
            }
            None => {}
        }
    }

    // Response hints: intercept known-deprecated host error responses.
    {
        let hostname = common::util::strip_port(host);
        if let Some(hint) =
            super::hints::find_hint(hostname, &path, status.as_u16(), injection_count)
        {
            info!(
                method = %method,
                url = %url,
                status = %status.as_u16(),
                hint = %hint.error_code,
                "deprecated host — returning response hint"
            );
            return Ok(super::hints::hint_response(hint, hostname, &path));
        }
    }

    // If no credentials were injected and upstream returned 401/403,
    // guide the agent to connect/configure credentials in OneCLI.
    // Real OAuth exchanges are exempt (see `is_real_oauth_exchange`): their
    // 401s are the provider talking to the client, not a missing credential.
    //
    // A 404 counts too when it means "wrong host" rather than "no such
    // resource" (see `wrong_host_not_found`).
    let wrong_host_404 = status == StatusCode::NOT_FOUND
        && wrong_host_not_found(
            common::util::strip_port(host),
            &path,
            rules
                .host_mismatch
                .as_deref()
                .and_then(|choices| choices.first())
                .map(|choice| choice.provider.as_str()),
        );

    // Where an approved request's real result is recorded (see
    // `ApprovedResultTarget`).
    let result_target = approval_log_id
        .as_ref()
        .zip(approval_result_shape.as_ref())
        .map(|(log_id, (app, action))| ApprovedResultTarget {
            pool: engine.pool.clone(),
            log_id: log_id.clone(),
            provider: rules.winning_provider.clone(),
            per_record: summary::outcome::answers_per_record(app, method.as_str(), &path),
            action: summary::clamp(action, 120),
        });
    if injection_count == 0
        && !is_real_oauth_exchange
        && (status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN || wrong_host_404)
    {
        // On an unknown host, a refusal the client must act on itself (a
        // registry token challenge: the nudge would strip it and break every
        // `podman pull` of a public image) or a web page no key gets past
        // reaches the client as sent. See `KeptAnswer`.
        let kept = KeptAnswer::of(&resp_headers);
        if let Some((error, resp)) =
            auth_failure_guidance(status, host, &path, rules, proxy_ctx, kept.is_none())
        {
            info!(method = %method, url = %url, status = %status.as_u16(), error, "uncredentialed auth failure answered with guidance");
            return guidance(error, resp);
        }
        info!(
            method = %method,
            url = %url,
            status = %status.as_u16(),
            reason = kept.map_or("", KeptAnswer::as_str),
            "forwarding an unknown host's own auth answer (no nudge)"
        );
    }

    // Some APIs (e.g. Google) return 400 instead of 401 for invalid/missing API keys.
    // Read the head of the body, no more, and check it for auth-related
    // keywords before deciding. Never the whole body: an upstream of the
    // caller's choosing can answer 400 with a body that never ends, and the
    // gateway would hold all of it. Real OAuth exchanges are exempt here
    // too: a 400 `invalid_grant` from a token endpoint must reach the
    // client verbatim.
    let upstream_stream: UpstreamStream = Box::pin(upstream_resp.bytes_stream());
    let upstream_stream: UpstreamStream = if injection_count == 0
        && !is_real_oauth_exchange
        && status == StatusCode::BAD_REQUEST
    {
        let mut stream = upstream_stream;
        let head = super::body::read_head(&mut stream, AUTH_CHECK_BODY_LIMIT)
            .await
            .context("reading 400 response body for auth check")?;
        let check_slice = &head.bytes[..head.bytes.len().min(AUTH_CHECK_BODY_LIMIT)];

        if body_indicates_auth_error(check_slice) {
            let kept = KeptAnswer::of(&resp_headers);
            if let Some((error, resp)) =
                auth_failure_guidance(status, host, &path, rules, proxy_ctx, kept.is_none())
            {
                info!(method = %method, url = %url, status = 400, error, "auth-related 400 answered with guidance");
                return guidance(error, resp);
            }
            info!(
                method = %method,
                url = %url,
                status = 400,
                reason = kept.map_or("", KeptAnswer::as_str),
                "forwarding an unknown host's own auth answer (no nudge)"
            );
        }

        // Not auth-related, or an unknown host's own answer: the 400 goes on
        // as any answer does, the head read here and then the rest, as a
        // stream.
        super::body::with_head(head.bytes, stream)
    } else {
        upstream_stream
    };

    let content_type = resp_headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("-");

    // The row the request log records for a forwarded request: status and
    // latency as the agent receives them, the injection facts, and the manual
    // approval outcome. Called once: either for the GitHub guidance below or
    // for the normal path, both answering for a request that was really sent.
    let forwarded_meta = |status: u16| {
        let mut meta = hooks::request_meta(
            proxy_ctx,
            host,
            method.as_str(),
            &path,
            status,
            start.elapsed().as_millis() as u32,
        )?;
        meta.injection_count = injection_count as u16;
        meta.injected = injection_count > 0;
        meta.service_refs = service_refs;
        hooks::attribute_to_connection(&mut meta, rules, injection_count);
        meta.connection_label = rules.connection_label.clone();
        if let Some((log_id, approved)) = approval_decision() {
            meta.existing_log_id = log_id;
            meta.decision = Some(approved);
        }
        meta.matched_rule = matched_rule;
        Some(meta)
    };

    // GitHub organization access: an organization refused the GitHub OAuth
    // connection's token (not approved / not SSO-authorized). See
    // `github_org_access`: the refusal is answered with guidance instead of
    // GitHub's body and recorded on the connection; a later success of the
    // refused endpoint clears it. Every other response streams as before.
    let upstream_stream = if super::github_org_access::applies(
        common::util::strip_port(host),
        rules.winning_provider.as_deref(),
        injection_count,
    ) {
        match github_org_access_check(
            upstream_stream,
            status,
            &resp_headers,
            &method,
            &path,
            rules,
            engine,
        )
        .await?
        {
            GitHubOrgAccess::Forward(stream) => stream,
            GitHubOrgAccess::Refused(refusal) => {
                info!(
                    method = %method,
                    url = %url,
                    org = %refusal.org,
                    reason = refusal.reason.as_str(),
                    "GitHub organization refused the connection; returning guidance"
                );
                let resp = response::github_org_access_required(
                    &refusal,
                    proxy_ctx.workspace_id.as_deref(),
                );
                if let Some(meta) = forwarded_meta(resp.status().as_u16()) {
                    telemetry::on_request(meta.into_event());
                }
                return Ok(resp);
            }
        }
    } else {
        upstream_stream
    };

    // An APPROVED request: record what the upstream actually did on the
    // approval's log row ("0 of 9 created: BillingCountry: …"), so the
    // person who approved it sees what happened. Only an answer that needs
    // its body read is peeked (a failure, or a per-record success), and the
    // peeked bytes are replayed in front of the rest: the agent reads the
    // response byte for byte. A plain success is judged by its status and
    // streams at once. Never an event stream: it may hold the head open for
    // minutes, and there is no one answer to read.
    let result_target = result_target
        .as_ref()
        .filter(|_| !content_type.contains("text/event-stream"));
    let upstream_stream: UpstreamStream = match result_target {
        None => upstream_stream,
        Some(target) if !target.reads_body(status) => {
            target.record(status, &resp_headers, None);
            upstream_stream
        }
        Some(target) => {
            let mut stream = upstream_stream;
            let head = super::body::read_head(&mut stream, summary::outcome::RESULT_BODY_PEEK)
                .await
                .context("reading an approved request's response")?;
            target.record(
                status,
                &resp_headers,
                head.complete.then_some(&head.bytes[..]),
            );
            super::body::with_head(head.bytes, stream)
        }
    };

    info!(
        method = %method,
        url = %url,
        status = %status.as_u16(),
        content_type = %content_type,
        injections_applied = injection_count,
        "MITM"
    );

    // Record every authenticated proxied request and stream the body back.
    let body_stream: hooks::BodyStream = match forwarded_meta(status.as_u16()) {
        Some(meta) => hooks::track_and_wrap(meta, upstream_stream),
        None => Box::pin(hooks::untracked(upstream_stream)),
    };
    // "Ended" means ended for an answer in flight too: the body is cut,
    // with an error, when its session stops (`session_stream`). All three
    // ways in pass here.
    let body_stream = match (
        &proxy_ctx.organization_id,
        &proxy_ctx.workspace_id,
        &proxy_ctx.session_id,
    ) {
        (Some(organization_id), Some(vault_id), Some(session_id)) => {
            let (pool, organization_id, vault_id, session_id) = (
                engine.pool.clone(),
                organization_id.clone(),
                vault_id.clone(),
                session_id.clone(),
            );
            let host = host.to_string();
            super::session_stream::ends_with_its_session(body_stream, async move {
                let why = crate::connect::open_connection_stopped(
                    &pool,
                    &organization_id,
                    &vault_id,
                    &session_id,
                )
                .await;
                warn!(host = %host, session_id = %session_id, reason = ?why, "response cut: its session stopped");
                why
            })
        }
        _ => body_stream,
    };

    let body = http_body_util::StreamBody::new(body_stream);
    let mut response = Response::new(Either::Right(body));
    *response.status_mut() = status;

    for (name, value) in forwarded_headers(&resp_headers, is_forwarded_response_header) {
        response.headers_mut().append(name.clone(), value.clone());
    }

    Ok(response)
}

/// The upstream body as a stream, so a peeked head can be replayed in front of
/// what was not read.
type UpstreamStream = futures_util::stream::BoxStream<'static, Result<Bytes, reqwest::Error>>;

/// The agent's request headers that go upstream: every one but the hop's
/// own and OneCLI's ([`is_forwarded_request_header`]). A credential goes on
/// after.
fn agent_headers(from: &hyper::HeaderMap) -> hyper::HeaderMap {
    let mut headers = hyper::HeaderMap::new();
    for (name, value) in forwarded_headers(from, is_forwarded_request_header) {
        headers.append(name.clone(), value.clone());
    }
    headers
}

/// `method` to `url` with `headers`, ready for a body and [`send_upstream`].
fn request_upstream(
    http_client: &reqwest::Client,
    method: &hyper::Method,
    url: &str,
    headers: &hyper::HeaderMap,
) -> reqwest::RequestBuilder {
    http_client
        .request(method.clone(), url)
        .headers(headers.clone())
}

/// Why a send got no answer ([`send_upstream`]).
enum Unanswered {
    /// The send failed: nothing was dialed, or the connection broke.
    Failed(reqwest::Error),
    /// The answer's head did not come within [`upstream_header_timeout`].
    TimedOut,
}

/// Send `request` and wait for its answer's head, no longer than
/// [`upstream_header_timeout`]. The bound is around `send()` alone, which
/// resolves once the response head has been read: the body streams from
/// the `Response` afterwards, outside the deadline, so SSE and long
/// downloads stay unbounded. `reqwest`'s own `timeout`s could not be used:
/// both are total deadlines still enforced while the body streams, and
/// `read_timeout` fires on idle but healthy streams. Without the bound, an
/// upstream that accepts the request and never answers leaves it pending
/// for ever while the client sees only its own eventual timeout.
async fn send_upstream(request: reqwest::RequestBuilder) -> Result<reqwest::Response, Unanswered> {
    match tokio::time::timeout(upstream_header_timeout(), request.send()).await {
        Ok(Ok(resp)) => Ok(resp),
        Ok(Err(e)) => Err(Unanswered::Failed(e)),
        Err(_elapsed) => Err(Unanswered::TimedOut),
    }
}

/// The outcome of [`github_org_access_check`].
enum GitHubOrgAccess {
    /// Not an organization refusal: forward this stream (the upstream body,
    /// with any peeked head replayed in front of the unread rest).
    Forward(UpstreamStream),
    /// An organization refused the token: answer with guidance instead.
    Refused(super::github_org_access::OrgRefusal),
}

/// Read GitHub's answer to a request the GitHub OAuth connection injected
/// into, and keep the connection's `githubOrgAccess` record in step with it.
/// Only a 403 is peeked, and only its first `BODY_LIMIT` bytes; anything
/// beyond streams on untouched, so a 403 that is not a refusal reaches the
/// agent byte for byte.
async fn github_org_access_check(
    mut stream: UpstreamStream,
    status: StatusCode,
    headers: &hyper::HeaderMap,
    method: &hyper::Method,
    path: &str,
    rules: &ResolvedRules,
    engine: &crate::connect::PolicyEngine,
) -> Result<GitHubOrgAccess> {
    use super::github_org_access::{classify, record_writes, BODY_LIMIT};

    let mut refusal = None;
    if status == StatusCode::FORBIDDEN {
        let head = super::body::read_head(&mut stream, BODY_LIMIT)
            .await
            .context("reading GitHub 403 body")?;
        refusal = classify(status, headers, &head.bytes);
        if refusal.is_none() {
            stream = super::body::with_head(head.bytes, stream);
        }
    }

    if let Some(connection_id) = rules.winning_connection_id.as_deref() {
        for write in record_writes(
            rules.github_org_access.as_ref(),
            refusal.as_ref(),
            status,
            method,
            path,
        ) {
            spawn_github_org_access_write(engine.pool.clone(), connection_id.to_string(), write);
        }
    }

    Ok(match refusal {
        Some(refusal) => GitHubOrgAccess::Refused(refusal),
        None => GitHubOrgAccess::Forward(stream),
    })
}

/// Where an APPROVED request's real result is recorded: its approval's
/// request-log row. `provider` is the provider of the connection whose
/// credential the request carried (`github-app`, not the `github` its shared
/// host resolves to), or `None` when none was injected; `per_record` says the
/// upstream answers record by record (a Salesforce Collections or Composite
/// call), so even its 200 is read; `action` is the card's own title, whose
/// verb the result line reads in.
struct ApprovedResultTarget {
    pool: sqlx::PgPool,
    log_id: String,
    provider: Option<String>,
    per_record: bool,
    action: String,
}

impl ApprovedResultTarget {
    /// Whether this answer must be read to be judged: a failure (for its
    /// message) or a per-record success (for its breakdown).
    fn reads_body(&self, status: StatusCode) -> bool {
        self.per_record || !status.is_success()
    }

    /// Record what the upstream answered (`extra_data.approval_result`), off
    /// the request path. Best-effort: the response reaches the agent either
    /// way, and a failed write only means the card keeps a plain "Approved".
    /// `body` is the whole body as received, or `None` when it was not read
    /// or was cut; a body that does not decode counts as unread. Nothing is
    /// written when the answer can't be judged.
    fn record(&self, status: StatusCode, headers: &hyper::HeaderMap, body: Option<&[u8]>) {
        let decoded =
            body.and_then(|b| super::body::decoded(headers, b, summary::outcome::RESULT_BODY_PEEK));
        let Some(mut result) =
            summary::outcome::request_result(self.per_record, status.as_u16(), decoded.as_deref())
        else {
            return;
        };
        summary::outcome::unmask_refusal(
            self.provider.as_deref().unwrap_or_default(),
            status.as_u16(),
            summary::outcome::RateLimitHeaders {
                remaining: headers
                    .get("x-ratelimit-remaining")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.trim().parse::<u64>().ok()),
                retry_after: headers.contains_key(hyper::header::RETRY_AFTER),
            },
            &mut result,
        );
        let Ok(mut json) = serde_json::to_value(&result) else {
            return;
        };
        json["action"] = serde_json::Value::String(self.action.clone());
        let pool = self.pool.clone();
        let log_id = self.log_id.clone();
        let drain_guard = shutdown::task_guard();
        tokio::spawn(async move {
            let _drain_guard = drain_guard;
            let write = || db::record_approval_result(&pool, &log_id, &json);
            if let Err(error) = written(&RESULT_ROW_WAITS, write).await {
                warn!(log_id = %log_id, %error, "recording an approved request's result failed");
            }
        });
    }
}

/// How long after a result found no row to write to it is written again.
///
/// The row is the telemetry flush's to write, a moment after the request it
/// is for. A request approved at once can have its result before its row
/// (a kept call a program approves, a test), and that result was lost: the
/// card kept a plain "Approved". The last wait ends past a whole flush
/// interval, so a row that is ever written is found.
const RESULT_ROW_WAITS: [Duration; 3] = [
    Duration::from_millis(250),
    Duration::from_secs(1),
    Duration::from_secs(telemetry::core::FLUSH_INTERVAL_SECS),
];

/// Run `write` until it says it wrote a row, waiting each of `waits` in turn
/// after a try that wrote none. `false` when none did. An error ends it:
/// nothing says the next try would do better.
async fn written<F, Fut>(waits: &[Duration], mut write: F) -> anyhow::Result<bool>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<bool>>,
{
    for wait in waits {
        if write().await? {
            return Ok(true);
        }
        tokio::time::sleep(*wait).await;
    }
    write().await
}

/// Apply one change to a connection's GitHub organization record, off the
/// request path: the agent's answer never waits on the write, and a failed
/// write only delays the dashboard until the next refusal or success. Held by
/// the shutdown drain like the token-refresh write.
fn spawn_github_org_access_write(
    pool: sqlx::PgPool,
    connection_id: String,
    write: super::github_org_access::RecordWrite,
) {
    use super::github_org_access::RecordWrite;

    let drain_guard = shutdown::task_guard();
    tokio::spawn(async move {
        let _drain_guard = drain_guard;
        let (org, result) = match &write {
            RecordWrite::Record { org, entry } => (
                org,
                db::record_github_org_access(&pool, &connection_id, org, entry).await,
            ),
            RecordWrite::Clear { org, expected } => (
                org,
                db::clear_github_org_access(&pool, &connection_id, org, expected).await,
            ),
        };
        let recorded = matches!(write, RecordWrite::Record { .. });
        match result {
            Ok(changed) => tracing::debug!(
                connection_id = %connection_id,
                org = %org,
                recorded,
                changed,
                "github org access state written"
            ),
            Err(e) => warn!(
                connection_id = %connection_id,
                org = %org,
                recorded,
                error = %e,
                "github org access state write failed"
            ),
        }
    });
}

/// The answer for a name lookup that timed out on a request whose rules
/// recorded a host mismatch, with its activity row. `None` for every other
/// refusal, which keeps the guard's own answer.
///
/// A request to a host none of the agent's host-gated connections is bound to
/// usually names a host that does not exist. A resolver that is slow to say
/// so ends at the lookup's limit, and the agent would read "send it again"
/// where the wrong host is the cause. Nothing was sent, and the answer reads
/// only what resolution recorded (each connection's id, label, provider and
/// bound host), so it is the same 421 a failed lookup gets.
///
/// An address that is not allowed stays a 403 whatever the rules recorded.
///
/// Shared by the HTTP forward path and the WebSocket upgrade.
pub(crate) fn mismatch_for_timed_out_lookup(
    rules: &ResolvedRules,
    proxy_ctx: &ProxyContext,
    policy_host: &str,
    method: &str,
    path: &str,
    start: std::time::Instant,
    refusal: &super::egress::GuardRefusal,
) -> Option<Response<hooks::ForwardResponseBody>> {
    let super::egress::GuardRefusal::LookupTimedOut(_) = refusal else {
        return None;
    };
    let connections = rules.host_mismatch.as_deref()?;
    let hostname = common::util::strip_port(policy_host);
    hooks::record_host_mismatch_failure(proxy_ctx, hostname, method, path, start);
    Some(response::service_host_mismatch(hostname, path, connections))
}

/// The guidance that replaces an uncredentialed upstream auth failure, most
/// specific first, as (stable error code, response). `None` only for an
/// unknown host when `nudge_unknown_host` is off (the upstream's own answer
/// must reach the client, see [`KeptAnswer`]). Shared by the
/// 401/403 path and the auth-shaped 400 path, so the two can never answer
/// differently.
fn auth_failure_guidance(
    status: StatusCode,
    host: &str,
    path: &str,
    rules: &ResolvedRules,
    proxy_ctx: &ProxyContext,
    nudge_unknown_host: bool,
) -> Option<(&'static str, Response<hooks::ForwardResponseBody>)> {
    let sent = response::Uncredentialed::Sent(status);
    missing_credential_guidance(sent, host, path, rules, proxy_ctx).or_else(|| {
        // Nothing in the vault serves it. A host no app is known for keeps
        // the upstream's own answer unless the caller asks for the nudge.
        let hostname = common::util::strip_port(host);
        let known = apps::guidance_provider_for(hostname, path).is_some()
            || apps::provider_for_host(hostname).is_some();
        (known || nudge_unknown_host)
            .then(|| no_service_guidance(status, hostname, path, proxy_ctx))
    })
}

/// The answer to an address-form request the session has no credential
/// for, as (stable error code, response). The agent named the host itself,
/// so a request the gateway adds nothing to would make it an open relay:
/// nothing is sent, and the answer says why in the words an upstream's
/// refusal of the same request gets ([`auth_failure_guidance`]). A 403,
/// or the 421 of a service bound to another host.
pub fn no_credential_refusal(
    host: &str,
    path: &str,
    rules: &ResolvedRules,
    proxy_ctx: &ProxyContext,
) -> (&'static str, Response<hooks::ForwardResponseBody>) {
    let request = response::Uncredentialed::NotSent;
    missing_credential_guidance(request, host, path, rules, proxy_ctx).unwrap_or_else(|| {
        no_service_guidance(
            request.status(),
            common::util::strip_port(host),
            path,
            proxy_ctx,
        )
    })
}

/// `no_service`: nothing in the vault serves the request.
fn no_service_guidance(
    status: StatusCode,
    hostname: &str,
    path: &str,
    proxy_ctx: &ProxyContext,
) -> (&'static str, Response<hooks::ForwardResponseBody>) {
    (
        response::ERROR_NO_SERVICE,
        response::no_service(
            status,
            hostname,
            path,
            proxy_ctx.workspace_id.as_deref(),
            proxy_ctx.session_id.as_deref(),
        ),
    )
}

/// What the vault has for a request that carries no credential, most
/// specific first. `None`: the vault has nothing for it.
fn missing_credential_guidance(
    request: response::Uncredentialed,
    host: &str,
    path: &str,
    rules: &ResolvedRules,
    proxy_ctx: &ProxyContext,
) -> Option<(&'static str, Response<hooks::ForwardResponseBody>)> {
    let status = request.status();
    let hostname = common::util::strip_port(host);
    let workspace_id = proxy_ctx.workspace_id.as_deref();
    let session_id = proxy_ctx.session_id.as_deref();

    // 1. A host-gated service of the session on the wrong host: the session
    //    HAS the credential, the URL is what is wrong. Checked before
    //    `not_in_session`, which is often also true here (the broad suffix
    //    match) and would send the agent to ask for what it holds.
    if let Some(connections) = rules.host_mismatch.as_deref() {
        return Some((
            response::ERROR_SERVICE_HOST_MISMATCH,
            response::service_host_mismatch(hostname, path, connections),
        ));
    }

    // 2. A secret of the session for this host whose value could not be
    //    produced: the fix is entering it again, never asking for it
    //    (`not_in_session` is not even resolved then).
    if let Some(service_id) = rules.credential_unavailable.as_deref() {
        return Some((
            response::ERROR_CREDENTIAL_UNAVAILABLE,
            response::credential_unavailable(request, service_id, hostname, path, workspace_id),
        ));
    }

    // 3. The vault has a service for this request that the session cannot
    //    use: a secret for the host, or an account of THIS request's app.
    //    Anything else (the accounts serve another app on this shared host,
    //    or each one is waiting on a reconnect) falls through.
    let out_of_session = match &rules.not_in_session {
        Some(OutOfSession::Secret(id)) => Some((id.as_str(), None)),
        Some(OutOfSession::AppConnections(unlisted)) => unlisted_app_for(unlisted, hostname, path)
            .map(|app| (app.service_id.as_str(), Some(app.provider.as_str()))),
        None => None,
    };
    if let Some((service_id, provider)) = out_of_session {
        return Some((
            response::ERROR_NOT_IN_SESSION,
            response::not_in_session(
                status,
                service_id,
                provider,
                hostname,
                path,
                workspace_id,
                session_id,
            ),
        ));
    }

    // 4. The session lists a service for this request and the vault's
    //    permissions withhold it (not set, or the whole service at never):
    //    the fix is on the service's page, never adding what the vault
    //    already has.
    withheld_for(&rules.withheld, hostname, path).map(|service| {
        (
            response::withheld_code(service.why),
            response::withheld(
                request,
                service.why,
                &service.service_id,
                service.provider.as_deref(),
                hostname,
                path,
                workspace_id,
            ),
        )
    })
}

/// Whether an uncredentialed upstream 404 means "wrong host" rather than "no
/// such resource", so it is answered with the bound host:
///
/// - On a provider's non-injecting alias host (`api.salesforce.com`,
///   `api.snowflake.com`) only under the API surface that exists solely on
///   the tenant's own host (`/services/data/`, `/api/v2/`). The alias's own
///   APIs (Salesforce's Einstein models) keep their genuine 404s.
/// - On any other host, when a selected host-bound connection of
///   `mismatched_provider` refused this request for going to a sibling host
///   in its zone (`oauth2.snowflakecomputing.com` for a connection bound to
///   `acme.snowflakecomputing.com`), and that zone holds only tenant hosts
///   (`apps::zone_404_means_wrong_host`): that host is not the agent's
///   tenant, so its 404 says nothing about the agent's data.
fn wrong_host_not_found(hostname: &str, path: &str, mismatched_provider: Option<&str>) -> bool {
    match apps::alias_host(hostname) {
        Some(alias) => path.starts_with(alias.wrong_host_404_prefix),
        None => mismatched_provider.is_some_and(apps::zone_404_means_wrong_host),
    }
}

/// Whose credential a server refused, for a git request it answered 401.
#[derive(Debug, PartialEq)]
enum Refused<'a> {
    /// The app connection the request went out with.
    Connection { id: &'a str, provider: &'a str },
    /// A custom key of the vault or the organization.
    Key(&'a inject::secret_choice::SecretRef),
}

/// The one service whose credential went out on the request, if exactly one
/// did. `carried` is what `apply_injections_tracked` applied and `applied`
/// the rules it was given. With two, either may be the one the server
/// refused, so none is named and the server's own answer goes to git.
fn refused_credential<'a>(
    carried: &[common::service_ref::ServiceRef],
    applied: &'a [inject::InjectionRule],
    rules: &'a ResolvedRules,
) -> Option<Refused<'a>> {
    let [only] = carried else { return None };
    match only.kind {
        common::service_ref::ServiceKind::AppConnection => Some(Refused::Connection {
            id: rules
                .winning_connection_id
                .as_deref()
                .filter(|id| *id == only.id)?,
            provider: rules.winning_provider.as_deref()?,
        }),
        common::service_ref::ServiceKind::Secret => applied
            .iter()
            .filter(|rule| rule.service.as_ref() == Some(only))
            .find_map(|rule| rule.secret.as_ref())
            .map(Refused::Key),
    }
}

/// A request-log event for one step of a manual approval: the pending row
/// (pre-assigned `log_id`, so the resolution can find it) or its resolution
/// (`existing_log_id`, updating that row in place). `meta` is `None` for an
/// unauthenticated request, which is never logged.
pub(crate) fn emit_approval_telemetry(
    meta: Option<hooks::RequestMeta>,
    decision: telemetry::core::RequestDecision,
    log_id: Option<String>,
    existing_log_id: Option<String>,
    matched_rule: Option<policy::MatchedRule>,
) {
    let Some(mut meta) = meta else {
        return;
    };
    meta.decision = Some(decision);
    meta.existing_log_id = existing_log_id;
    meta.matched_rule = matched_rule;
    let mut event = meta.into_event();
    event.log_id = log_id;
    telemetry::on_request(event);
}

/// Check if a response body contains auth-related error keywords,
/// indicating a 400 is actually an authentication failure.
fn body_indicates_auth_error(body: &[u8]) -> bool {
    let text = String::from_utf8_lossy(body);
    let lower = text.to_ascii_lowercase();
    const AUTH_KEYWORDS: &[&str] = &[
        "api key",
        "api_key",
        "apikey",
        "unauthorized",
        "unauthenticated",
        "authentication",
        // Dropbox's 400 says "Invalid authorization value in HTTP header" —
        // the Authorization HEADER is how several APIs phrase a missing or
        // bad credential in a 400 body. Matched as the two-word phrases only:
        // bare "authorization" would also catch OAuth-protocol 400s that must
        // reach the agent verbatim ("authorization_pending" device-flow
        // polls, "Malformed authorization code." exchanges — and
        // oauth2.googleapis.com is a registered host).
        "authorization header",
        "authorization value",
        "credentials",
        "access denied",
        "permission denied",
        "invalid token",
        "token expired",
        "not authenticated",
    ];
    AUTH_KEYWORDS.iter().any(|kw| lower.contains(kw))
}

/// The error for an upstream send that failed, as mitm.rs and the HTTP-proxy
/// path log it (`error = ?e`). reqwest's own message carries the full upstream
/// URL, injected query credentials included, so that is dropped and the
/// masked `url` named instead.
fn send_failure(e: reqwest::Error, url: &str) -> anyhow::Error {
    anyhow::Error::new(e.without_url()).context(format!("forwarding to {url}"))
}

/// Whether a failed send had reached the upstream and was cut off in the TLS
/// handshake: the host took the connection, then reset or closed it. A name
/// that does not resolve, or a dial that is refused, never gets that far.
///
/// Never behind an operator's environment proxy. There the gateway dials the
/// proxy, and a close may be the proxy's own (one that resets a destination
/// it does not allow), so it cannot be pinned on the host.
pub(crate) fn closed_during_handshake(error: &reqwest::Error) -> bool {
    error.is_connect() && !super::egress::env_proxy_configured() && peer_closed(error)
}

/// Whether a failure to connect holds the peer resetting or closing the
/// connection. A dial that is refused or times out does not, so on a
/// connection still being opened this is the TLS handshake cut off.
pub(crate) fn peer_closed(error: &(dyn std::error::Error + 'static)) -> bool {
    use std::io::ErrorKind;

    std::iter::successors(Some(error), |&cause| cause.source())
        .filter_map(|cause| cause.downcast_ref::<std::io::Error>())
        .flat_map(io_error_kinds)
        .any(|kind| {
            matches!(
                kind,
                ErrorKind::ConnectionReset | ErrorKind::UnexpectedEof | ErrorKind::BrokenPipe
            )
        })
}

/// The kind of an I/O error, then of each I/O error it wraps. The client
/// hands the TLS connector's error over inside one of kind `Other`, where
/// `source()` does not look.
fn io_error_kinds(error: &std::io::Error) -> impl Iterator<Item = std::io::ErrorKind> + '_ {
    std::iter::successors(Some(error), |wrapper| {
        wrapper.get_ref()?.downcast_ref::<std::io::Error>()
    })
    .map(std::io::Error::kind)
}

/// The 502 for a request that never reached the upstream, by how far it got
/// ([`closed_during_handshake`]).
pub(crate) fn undelivered_response<S>(
    closed_during_handshake: bool,
    host: &str,
) -> Response<response::ForwardBody<S>> {
    if closed_during_handshake {
        response::upstream_closed_handshake(host)
    } else {
        response::upstream_unreachable(host)
    }
}

// ── Tests ────────────────────────────────────────────────────────────────

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use hyper::body::Incoming;

    // ── Whose credential a git 401 is laid on ─────────────────────────────

    #[test]
    fn a_git_401_is_laid_on_the_one_service_whose_credential_went_out() {
        use common::service_ref::ServiceRef;
        let rule = |service: ServiceRef, key: Option<&str>| inject::InjectionRule {
            path_pattern: "*".to_string(),
            injections: Vec::new(),
            secret: key.map(|name| inject::secret_choice::SecretRef {
                id: service.id.clone(),
                name: name.to_string(),
                scope: "workspace".to_string(),
            }),
            llm: None,
            service: Some(service),
            allow_plain_http: false,
        };
        let applied = [
            rule(ServiceRef::secret("k1"), Some("ci key")),
            rule(ServiceRef::secret("k2"), Some("other key")),
            rule(ServiceRef::secret("plain"), None),
            rule(ServiceRef::app_connection("c1"), None),
        ];
        let rules = ResolvedRules {
            winning_connection_id: Some("c1".to_string()),
            winning_provider: Some("github".to_string()),
            ..permissive_rules()
        };
        let refused = |carried: &[ServiceRef]| refused_credential(carried, &applied, &rules);

        assert!(matches!(
            refused(&[ServiceRef::secret("k2")]),
            Some(Refused::Key(key)) if key.name == "other key"
        ));
        assert_eq!(
            refused(&[ServiceRef::app_connection("c1")]),
            Some(Refused::Connection {
                id: "c1",
                provider: "github"
            })
        );
        // Two went out: either may be the one refused.
        assert_eq!(
            refused(&[ServiceRef::secret("k1"), ServiceRef::secret("k2")]),
            None
        );
        assert_eq!(
            refused(&[ServiceRef::app_connection("c1"), ServiceRef::secret("k1")]),
            None
        );
        // Not a custom key, not the request's connection, or nothing at all.
        assert_eq!(refused(&[ServiceRef::secret("plain")]), None);
        assert_eq!(refused(&[ServiceRef::app_connection("c2")]), None);
        assert_eq!(refused(&[]), None);
    }

    // ── Connection-listed headers and the approval card ──────────────────

    #[test]
    fn headers_the_connection_header_names_are_not_passed_on() {
        let mut h = hyper::HeaderMap::new();
        h.insert("connection", "keep-alive, X-Hop-Secret".parse().unwrap());
        h.append("connection", " x-other-hop ".parse().unwrap());
        h.insert("x-hop-secret", "v".parse().unwrap());
        h.insert("x-other-hop", "v".parse().unwrap());
        h.insert("content-type", "application/json".parse().unwrap());
        for keep in [is_forwarded_request_header, is_forwarded_response_header] {
            let kept: Vec<&str> = forwarded_headers(&h, keep)
                .map(|(n, _)| n.as_str())
                .collect();
            assert_eq!(kept, vec!["content-type"]);
        }
    }

    #[test]
    fn the_approval_card_never_shows_a_cookie_or_a_credential_header() {
        let mut h = hyper::HeaderMap::new();
        for name in [
            "authorization",
            "x-api-key",
            "cookie",
            "proxy-authorization",
        ] {
            h.insert(HeaderName::from_static(name), "secret".parse().unwrap());
        }
        h.insert("content-type", "application/json".parse().unwrap());
        let card = card_headers(&h);
        assert_eq!(card.keys().collect::<Vec<_>>(), vec!["content-type"]);
    }

    // ── is_forwarded_request_header ──────────────────────────────────────

    #[test]
    fn request_header_strips_hop_by_hop() {
        for &name in HOP_BY_HOP_HEADERS {
            let header = HeaderName::from_static(name);
            assert!(
                !is_forwarded_request_header(&header),
                "{name} should be stripped from requests"
            );
        }
    }

    #[test]
    fn request_header_strips_host_and_content_length() {
        assert!(!is_forwarded_request_header(&HeaderName::from_static(
            "host"
        )));
        assert!(!is_forwarded_request_header(&HeaderName::from_static(
            "content-length"
        )));
    }

    #[test]
    fn request_header_strips_the_service_id() {
        assert!(!is_forwarded_request_header(&HeaderName::from_static(
            crate::connect::SERVICE_ID_HEADER
        )));
    }

    /// Every header an AWS finalizer reads is one the agent cannot send.
    #[test]
    fn request_header_strips_the_internal_aws_headers() {
        for provider in ["aws", "aws-role"] {
            let names = apps::credential_headers(provider);
            assert!(!names.is_empty(), "{provider} has credential headers");
            for header in names {
                assert!(
                    !is_forwarded_request_header(&HeaderName::from_static(header.header_name)),
                    "{} should be stripped from requests",
                    header.header_name
                );
            }
        }
        assert!(!is_forwarded_request_header(&HeaderName::from_static(
            "x-onecli-aws-session-policy"
        )));
    }

    #[test]
    fn request_header_strips_the_batch_grouping_headers() {
        for name in approval::BATCH_HEADERS {
            assert!(
                !is_forwarded_request_header(&HeaderName::from_static(name)),
                "{name} must never reach the upstream API"
            );
        }
    }

    #[test]
    fn request_header_passes_application_headers() {
        let forwarded = [
            "content-type",
            "authorization",
            "accept",
            "user-agent",
            "x-api-key",
            "cache-control",
        ];
        for name in forwarded {
            let header = HeaderName::from_static(name);
            assert!(
                is_forwarded_request_header(&header),
                "{name} should be forwarded in requests"
            );
        }
    }

    // ── is_forwarded_response_header ─────────────────────────────────────

    #[test]
    fn response_header_strips_hop_by_hop() {
        for &name in HOP_BY_HOP_HEADERS {
            let header = HeaderName::from_static(name);
            assert!(
                !is_forwarded_response_header(&header),
                "{name} should be stripped from responses"
            );
        }
    }

    #[test]
    fn response_header_preserves_content_length() {
        assert!(is_forwarded_response_header(&HeaderName::from_static(
            "content-length"
        )));
    }

    // An API cannot pass its answer off as the gateway's: agents open the
    // `url` of a `no_service` answer in the person's browser.
    #[test]
    fn response_header_never_passes_on_an_upstream_decision() {
        let mut h = hyper::HeaderMap::new();
        h.insert(response::DECISION_HEADER, "no_credential".parse().unwrap());
        h.insert(response::ERROR_HEADER, "no_service".parse().unwrap());
        h.insert("content-type", "application/json".parse().unwrap());
        let kept: Vec<&str> = forwarded_headers(&h, is_forwarded_response_header)
            .map(|(n, _)| n.as_str())
            .collect();
        assert_eq!(kept, vec!["content-type"]);
        // A request header of that name is the agent's own business.
        assert!(is_forwarded_request_header(&HeaderName::from_static(
            response::DECISION_HEADER
        )));
    }

    #[test]
    fn response_header_passes_application_headers() {
        let forwarded = [
            "content-type",
            "content-length",
            "authorization",
            "accept",
            "user-agent",
            "x-api-key",
            "cache-control",
        ];
        for name in forwarded {
            let header = HeaderName::from_static(name);
            assert!(
                is_forwarded_response_header(&header),
                "{name} should be forwarded in responses"
            );
        }
    }

    // ── body_indicates_auth_error ───────────────────────────────────────

    #[test]
    fn auth_error_detects_api_key() {
        let body = br#"{"error": {"message": "API key not valid"}}"#;
        assert!(body_indicates_auth_error(body));
    }

    #[test]
    fn auth_error_detects_dropbox_invalid_authorization_400() {
        // Dropbox answers a missing credential with a plain-text 400, not a
        // 401: this exact phrase must keep routing to no_service or
        // the chat's connect card never shows for Dropbox.
        let body = br#"Error in call to API function "files/list_folder": Invalid authorization value in HTTP header/URL parameter"#;
        assert!(body_indicates_auth_error(body));
    }

    #[test]
    fn auth_error_detects_missing_authorization_header_400() {
        // The other half of the header-noun phrasing: "Authorization header"
        // (Dropbox pins "authorization value" above).
        let body = br#"{"message": "Missing Authorization header"}"#;
        assert!(body_indicates_auth_error(body));
    }

    #[test]
    fn auth_error_ignores_oauth_device_flow_pending_400() {
        // Google's device-flow poll answers 400 `authorization_pending` until
        // the user approves — and oauth2.googleapis.com is a registered
        // gateway host. Matching it would replace the body the OAuth client
        // must keep reading with a bogus "not connected" refusal.
        let body = br#"{"error": "authorization_pending"}"#;
        assert!(!body_indicates_auth_error(body));
    }

    #[test]
    fn auth_error_ignores_oauth_code_exchange_400() {
        // Authorization-CODE grant errors talk about the OAuth protocol, not
        // a missing credential on the proxied request.
        let body =
            br#"{"error": "invalid_grant", "error_description": "Malformed authorization code."}"#;
        assert!(!body_indicates_auth_error(body));
    }

    #[test]
    fn auth_error_detects_unauthenticated() {
        let body = br#"{"error": "Request is missing required authentication credential."}"#;
        assert!(body_indicates_auth_error(body));
    }

    #[test]
    fn auth_error_case_insensitive() {
        let body = br#"{"error": "UNAUTHORIZED access"}"#;
        assert!(body_indicates_auth_error(body));
    }

    #[test]
    fn auth_error_rejects_unrelated_400() {
        let body = br#"{"error": "invalid_argument", "message": "Field 'email' is required"}"#;
        assert!(!body_indicates_auth_error(body));
    }

    // ── Registry / token-exchange challenge detection (arm #4 passthrough) ──
    // Header values below are the real ones probed live 2026-08-22.

    fn www_auth(value: &str) -> hyper::HeaderMap {
        let mut h = hyper::HeaderMap::new();
        h.append(
            hyper::header::WWW_AUTHENTICATE,
            hyper::header::HeaderValue::from_str(value).unwrap(),
        );
        h
    }

    #[test]
    fn token_challenge_true_for_real_registries() {
        // A URL realm is the shape every pullable registry uses — the client
        // resolves it anonymously, so the gateway must NOT nudge.
        let registries = [
            // docker.io
            r#"Bearer realm="https://auth.docker.io/token",service="registry.docker.io""#,
            // docker.io on a real resource (scope present)
            r#"Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/ubuntu:pull""#,
            // Google Artifact Registry — NO service param
            r#"Bearer realm="https://us-docker.pkg.dev/v2/token""#,
            // gcr.io — service is UNQUOTED (bare token); realm still a URL
            r#"Bearer realm="https://gcr.io/v2/token",service=gcr.io"#,
            // public ECR
            r#"Bearer realm="https://public.ecr.aws/token/",service="public.ecr.aws",scope="aws""#,
            // self-hosted (Harbor-style) token server on an arbitrary host
            r#"Bearer realm="https://harbor.example.com/service/token",service="harbor-registry""#,
            // case-insensitive scheme
            r#"bearer realm="https://ghcr.io/token",service="ghcr.io""#,
        ];
        for c in registries {
            assert!(
                upstream_offers_anonymous_token_challenge(&www_auth(c)),
                "expected passthrough for: {c}"
            );
        }
    }

    #[test]
    fn token_challenge_false_keeps_the_nudge() {
        // These must KEEP the credential nudge — either there is no anonymous
        // flow to break, or no challenge at all.
        let nudge = [
            // OpenAI — Bearer but realm is a LABEL, not a URL
            r#"Bearer realm="OpenAI API""#,
            // Stripe — Basic scheme (client supplies its own creds)
            r#"Basic realm="Stripe""#,
            // Azure — Bearer but authorization_uri, error=, and NO realm
            r#"Bearer authorization_uri="https://login.windows.net/", error="invalid_token", error_description="missing header""#,
            // Bearer with no realm at all
            "Bearer",
            // realm present but not http(s)
            r#"Bearer realm="ftp://example.com/token""#,
            // relative / non-absolute realm
            r#"Bearer realm="/token""#,
            // a param that merely ends in "realm" must not match
            r#"Bearer myrealm="https://evil.example/token""#,
            // Basic with a URL realm (unusual) must not match — Basic is not
            // the anonymous token dance, AND the URL label even contains the
            // substring "bearer" (regression: a naive substring match matched).
            r#"Basic realm="https://bearer.example.com/login""#,
            // The realm= is NESTED inside another param's quoted value — only a
            // param whose NAME is realm counts (regression: nested match).
            r#"Bearer error="see realm=https://x/token for details""#,
        ];
        for c in nudge {
            assert!(
                !upstream_offers_anonymous_token_challenge(&www_auth(c)),
                "expected nudge (no passthrough) for: {c}"
            );
        }
    }

    #[test]
    fn token_challenge_true_when_bearer_shares_a_line_with_basic() {
        // Two challenges on ONE header line, Basic first: the Bearer's own URL
        // realm must still be found (regression: the first realm, "Corp", is
        // not a URL and would wrongly suppress passthrough → broken registry
        // pull). Order-independent.
        for c in [
            r#"Basic realm="Corp", Bearer realm="https://auth.docker.io/token",service="registry.docker.io""#,
            r#"Bearer realm="https://auth.docker.io/token",service="registry.docker.io", Basic realm="Corp""#,
        ] {
            assert!(
                upstream_offers_anonymous_token_challenge(&www_auth(c)),
                "expected passthrough for combined line: {c}"
            );
        }
    }

    #[test]
    fn token_challenge_realm_value_with_comma_is_not_split() {
        // A quoted realm containing a comma must not be truncated by the
        // challenge/param splitter.
        assert!(upstream_offers_anonymous_token_challenge(&www_auth(
            r#"Bearer realm="https://auth.example.com/token,v2",service="reg""#
        )));
    }

    #[test]
    fn token_challenge_handles_bws_before_equals_on_a_continuation_param() {
        // RFC 9110 auth-param allows BWS around '='. A continuation param whose
        // '=' is preceded by a space must still be recognized as this Bearer
        // challenge's realm (regression: classifying by first-whitespace-token
        // treated `realm =…` as a new auth-scheme and dropped the passthrough).
        assert!(upstream_offers_anonymous_token_challenge(&www_auth(
            r#"Bearer service="x", realm ="https://auth.docker.io/token""#
        )));
        // BWS on the FIRST param too.
        assert!(upstream_offers_anonymous_token_challenge(&www_auth(
            r#"Bearer realm = "https://auth.docker.io/token""#
        )));
    }

    #[test]
    fn token_challenge_multibyte_header_value_is_safely_ignored() {
        // A WWW-Authenticate field-value is ASCII (obs-text is rejected by
        // HeaderValue::to_str), so any value carrying a multibyte char is
        // conservatively dropped by the to_str filter — the function returns
        // false (keeps the nudge) and NEVER panics. Real registry/OAuth
        // challenges are ASCII; the splitter's own byte-boundary safety on
        // multibyte input is proven directly in
        // split_outside_quotes_respects_quotes_and_boundaries.
        assert!(!upstream_offers_anonymous_token_challenge(&www_auth(
            r#"Bearer realm="OpenAI™ API""#
        )));
        // Even a legitimate URL-realm Bearer is dropped if a multibyte char
        // appears anywhere on the same (malformed) header line — safe, not a
        // panic. A conformant ASCII line matches normally (covered elsewhere).
        assert!(!upstream_offers_anonymous_token_challenge(&www_auth(
            r#"Basic realm="Café", Bearer realm="https://auth.docker.io/token""#
        )));
    }

    #[test]
    fn split_outside_quotes_respects_quotes_and_boundaries() {
        let parts: Vec<&str> = split_outside_quotes(r#"a="x,y", b="z", c"#, b',')
            .map(str::trim)
            .collect();
        assert_eq!(parts, vec![r#"a="x,y""#, r#"b="z""#, "c"]);
        // A multibyte char adjacent to the separator: split points stay on char
        // boundaries (would panic if the byte scan mis-fired mid-codepoint).
        let parts: Vec<&str> = split_outside_quotes("café,x", b',').collect();
        assert_eq!(parts, vec!["café", "x"]);
        // No separator → one segment (the whole string).
        let parts: Vec<&str> = split_outside_quotes("solo", b',').collect();
        assert_eq!(parts, vec!["solo"]);
    }

    #[test]
    fn token_challenge_false_when_header_absent() {
        assert!(!upstream_offers_anonymous_token_challenge(
            &hyper::HeaderMap::new()
        ));
        // empty value
        assert!(!upstream_offers_anonymous_token_challenge(&www_auth("")));
    }

    #[test]
    fn token_challenge_true_across_multiple_header_lines() {
        // Two separate WWW-Authenticate lines: a Basic label-realm one and a
        // Bearer URL-realm one — the registry line wins.
        let mut h = www_auth(r#"Basic realm="Corp""#);
        h.append(
            hyper::header::WWW_AUTHENTICATE,
            hyper::header::HeaderValue::from_str(
                r#"Bearer realm="https://auth.docker.io/token",service="registry.docker.io""#,
            )
            .unwrap(),
        );
        assert!(upstream_offers_anonymous_token_challenge(&h));
    }

    fn response_headers(pairs: &[(&'static str, &'static str)]) -> hyper::HeaderMap {
        let mut h = hyper::HeaderMap::new();
        for (name, value) in pairs {
            h.append(*name, hyper::header::HeaderValue::from_static(value));
        }
        h
    }

    /// A page for a person to read: a Cloudflare challenge on any content
    /// type, or an HTML document whatever its parameters or casing.
    #[test]
    fn web_page_true_for_challenges_and_html() {
        let pages = [
            vec![("content-type", "text/html; charset=UTF-8")],
            vec![("content-type", "TEXT/HTML")],
            vec![("content-type", " text/html ;charset=utf-8")],
            vec![("content-type", "application/xhtml+xml")],
            vec![
                ("content-type", "application/json"),
                ("cf-mitigated", "challenge"),
            ],
            vec![("cf-mitigated", "Challenge")],
        ];
        for page in pages {
            assert!(
                upstream_answered_a_web_page(&response_headers(&page)),
                "expected a web page for: {page:?}"
            );
        }
    }

    /// An API's answer keeps the nudge: JSON, plain text, no content type,
    /// a media type that only starts like HTML, or a `cf-mitigated` with
    /// another value.
    #[test]
    fn web_page_false_for_api_answers() {
        let answers = [
            vec![],
            vec![("content-type", "application/json; charset=utf-8")],
            vec![("content-type", "application/problem+json")],
            vec![("content-type", "text/plain")],
            vec![("content-type", "text/html-sandboxed")],
            vec![
                ("content-type", "application/json"),
                ("cf-mitigated", "none"),
            ],
            vec![("cf-ray", "8f2b3c4d5e6f7a1b-SJC"), ("server", "cloudflare")],
        ];
        for answer in answers {
            assert!(
                !upstream_answered_a_web_page(&response_headers(&answer)),
                "expected an API answer for: {answer:?}"
            );
        }
    }

    /// The reason names the token challenge first (it is what the client
    /// acts on), then a web page, and is `None` when the nudge is right.
    #[test]
    fn kept_answer_names_the_reason() {
        let mut challenge = www_auth(r#"Bearer realm="https://auth.docker.io/token""#);
        challenge.append(
            hyper::header::CONTENT_TYPE,
            hyper::header::HeaderValue::from_static("text/html"),
        );
        assert_eq!(KeptAnswer::of(&challenge), Some(KeptAnswer::TokenChallenge));
        assert_eq!(
            KeptAnswer::of(&response_headers(&[("cf-mitigated", "challenge")])),
            Some(KeptAnswer::WebPage)
        );
        assert_eq!(
            KeptAnswer::of(&response_headers(&[("content-type", "application/json")])),
            None
        );
    }

    #[test]
    fn param_is_url_realm_quoted_bare_and_case() {
        assert!(param_is_url_realm(r#"realm="https://x/token""#));
        // bare token value (gcr.io ships unquoted params)
        assert!(param_is_url_realm("realm=https://x/token"));
        // case-insensitive param name
        assert!(param_is_url_realm(r#"REALM="https://x/token""#));
        // not a realm param
        assert!(!param_is_url_realm(r#"service="registry.docker.io""#));
        // realm but not a URL
        assert!(!param_is_url_realm(r#"realm="OpenAI API""#));
        // a name that merely ends in "realm"
        assert!(!param_is_url_realm(r#"myrealm="https://x""#));
    }

    #[test]
    fn is_absolute_http_url_accepts_only_real_urls() {
        for ok in [
            "https://auth.docker.io/token",
            "http://localhost:5000/token",
            "HTTPS://Auth.Example.com/Token", // scheme case-insensitive
            "https://host",                   // no path
        ] {
            assert!(is_absolute_http_url(ok), "should accept: {ok}");
        }
        for bad in [
            "ftp://example.com",
            "/token",        // relative
            "OpenAI API",    // label
            "https://",      // empty host
            "https:///path", // empty host with path
            "",
        ] {
            assert!(!is_absolute_http_url(bad), "should reject: {bad}");
        }
    }

    #[test]
    fn auth_error_handles_empty_body() {
        assert!(!body_indicates_auth_error(b""));
    }

    #[test]
    fn auth_error_handles_non_utf8() {
        // Invalid UTF-8 prefix + "api key"
        let body = &[0xFF, 0xFE, 0x61, 0x70, 0x69, 0x20, 0x6B, 0x65, 0x79];
        assert!(body_indicates_auth_error(body));
    }

    // ── upstream header deadline ─────────────────────────────────────────

    #[test]
    fn header_timeout_parses_explicit_seconds() {
        assert_eq!(
            parse_upstream_header_timeout(Some("7")),
            Duration::from_secs(7)
        );
        assert_eq!(
            parse_upstream_header_timeout(Some(" 42 ")),
            Duration::from_secs(42)
        );
    }

    #[test]
    fn header_timeout_rejects_zero_and_garbage() {
        // Zero means "504 everything", which no operator intends; both fall
        // back to the containment default.
        for bad in ["0", "", "abc", "-5", "1.5"] {
            assert_eq!(
                parse_upstream_header_timeout(Some(bad)),
                DEFAULT_UPSTREAM_HEADER_TIMEOUT,
                "{bad:?} should fall back to the default",
            );
        }
        assert_eq!(
            parse_upstream_header_timeout(None),
            DEFAULT_UPSTREAM_HEADER_TIMEOUT
        );
    }

    /// An upstream that completes the accept and reads the request, then never
    /// sends response headers. Counts accepted connections, which is how the
    /// no-replay assertion detects a second attempt: a replay cannot reuse the
    /// connection it abandoned, so it must appear as another accept.
    fn silent_upstream() -> (std::net::SocketAddr, Arc<std::sync::atomic::AtomicUsize>) {
        use std::io::Read;
        use std::sync::atomic::AtomicUsize;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind silent upstream");
        let addr = listener.local_addr().expect("local addr");
        let accepts = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&accepts);

        std::thread::spawn(move || {
            // Held open: closing would hand the gateway a connection error
            // instead of the indefinite wait under test.
            let mut held = Vec::new();
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                held.push(stream);
            }
        });

        (addr, accepts)
    }

    /// An upstream that sends response headers immediately, then dribbles the
    /// body out over longer than the header deadline. What the deadline must
    /// NOT cut off.
    fn slow_body_upstream(chunks: usize, gap: Duration) -> std::net::SocketAddr {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind slow upstream");
        let addr = listener.local_addr().expect("local addr");

        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let body_len = chunks * 6; // "chunkN" is 6 bytes for N in 0..=9
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: {body_len}\r\n\r\n"
                );
                let _ = stream.flush();
                for n in 0..chunks {
                    std::thread::sleep(gap);
                    let _ = write!(stream, "chunk{n}");
                    let _ = stream.flush();
                }
            }
        });

        addr
    }

    /// Uncredentialed, unrestricted rules: no injections (so the request is
    /// unmanaged traffic), no session policy. Keeps the
    /// test on the plain forwarding path. Shared with the WebSocket lane's
    /// test, so the rule set is spelled once.
    pub(crate) fn permissive_rules() -> ResolvedRules {
        ResolvedRules {
            injection_rules: Vec::new(),
            llm_fallbacks: Vec::new(),
            pending_injections: Vec::new(),
            source_values: Vec::new(),
            policy_rules_v2: db::PolicyV2Rules::default(),
            reachable_apps: db::ReachableApps::default(),
            not_in_session: None,
            withheld: Vec::new(),
            credential_unavailable: None,
            credential_skipped: false,
            intercept_token: None,
            plan: "free".to_string(),
            rewrite_host: None,
            connection_label: None,
            finalizer: None,
            body_transform: None,
            access_limit: None,
            winning_connection_id: None,
            winning_provider: None,
            github_org_access: None,
            winning_account_version: 0,
            host_mismatch: None,
        }
    }

    /// Serve exactly one request through the real `forward_request`, forwarding
    /// to `upstream_addr`. Returns the address a client should call.
    async fn gateway_serving_one_request(
        upstream_addr: std::net::SocketAddr,
    ) -> std::net::SocketAddr {
        gateway_serving_one_request_with(upstream_addr, permissive_rules).await
    }

    /// [`gateway_serving_one_request`] with the resolved rules chosen by the
    /// test — for behavior that depends on what resolution recorded.
    async fn gateway_serving_one_request_with(
        upstream_addr: std::net::SocketAddr,
        rules: fn() -> ResolvedRules,
    ) -> std::net::SocketAddr {
        gateway_serving_one_request_to(upstream_addr.to_string(), "http", rules).await
    }

    /// [`gateway_serving_one_request_with`] for a request addressed to `host`
    /// over `scheme` — for behavior keyed on the provider a real host
    /// identifies (e.g. the Drive guard on `www.googleapis.com`).
    async fn gateway_serving_one_request_to(
        host: String,
        scheme: &'static str,
        rules: fn() -> ResolvedRules,
    ) -> std::net::SocketAddr {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("client");
        gateway_serving_one_request_via(host, scheme, rules, client).await
    }

    /// [`gateway_serving_one_request_to`] with the upstream client chosen by
    /// the test (the production one resolves through the destination guard).
    async fn gateway_serving_one_request_via(
        host: String,
        scheme: &'static str,
        rules: fn() -> ResolvedRules,
        client: reqwest::Client,
    ) -> std::net::SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind gateway");
        let gateway_addr = listener.local_addr().expect("local addr");

        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept client");
            let io = hyper_util::rt::TokioIo::new(stream);

            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let host = host.clone();
                let client = client.clone();
                async move {
                    let cache = cache::in_memory();
                    let approvals = approval::in_memory();
                    let engine = crate::connect::PolicyEngine::test_stub();
                    // A full identity: a request without one is refused
                    // before it is forwarded, and these tests are about the
                    // forward.
                    let proxy_ctx = ProxyContext {
                        workspace_id: Some("ws".into()),
                        organization_id: Some("org".into()),
                        session_id: Some("session".into()),
                        session_name: None,
                        session_token: "test-token".to_string(),
                        unclaimed_until_ms: None,
                    };

                    forward_request(
                        req,
                        &host,
                        &host,
                        scheme,
                        client,
                        &rules(),
                        &*cache,
                        &proxy_ctx,
                        &approvals,
                        &engine,
                        kept::from_a_tunnel(&host),
                    )
                    .await
                }
            });

            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, service)
                .await;
        });

        gateway_addr
    }

    /// A GitHub App request's row names the app, not the `github` its shared
    /// host resolves to. Uncredentialed traffic, and a connection that won
    /// nothing, keep the host's provider.
    #[test]
    fn request_log_rows_name_the_injecting_connection_provider() {
        let ctx = ProxyContext {
            workspace_id: Some("ws".into()),
            organization_id: Some("org".into()),
            session_id: Some("session".into()),
            session_name: None,
            session_token: "test-token".to_string(),
            unclaimed_until_ms: None,
        };
        let row = || {
            hooks::request_meta(&ctx, "api.github.com:443", "GET", "/repos/o/r", 200, 1)
                .expect("authenticated request")
        };
        let github_app = ResolvedRules {
            winning_connection_id: Some("conn_1".into()),
            winning_provider: Some("github-app".into()),
            ..permissive_rules()
        };

        let mut injected = row();
        hooks::attribute_to_connection(&mut injected, &github_app, 1);
        assert_eq!(injected.provider, "github-app");

        let mut uncredentialed = row();
        hooks::attribute_to_connection(&mut uncredentialed, &github_app, 0);
        assert_eq!(uncredentialed.provider, "github");

        let mut no_winner = row();
        hooks::attribute_to_connection(&mut no_winner, &permissive_rules(), 1);
        assert_eq!(no_winner.provider, "github");
    }

    /// An upstream that answers every request with a fixed status and a tiny
    /// JSON body, then closes.
    fn fixed_status_upstream(status: u16) -> std::net::SocketAddr {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind fixed upstream");
        let addr = listener.local_addr().expect("local addr");
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let body = r#"{"upstream":"answer"}"#;
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.flush();
            }
        });
        addr
    }

    /// Uncredentialed rules where resolution recorded a host-gated mismatch:
    /// the agent's Salesforce connection is bound to `acme.my.salesforce.com`
    /// and this request went elsewhere.
    pub(crate) fn host_mismatch_rules() -> ResolvedRules {
        ResolvedRules {
            host_mismatch: Some(vec![crate::connect::ServiceChoice {
                id: "conn_sf".to_string(),
                label: Some("jane@acme.com".to_string()),
                provider: "salesforce".to_string(),
                display_name: Some("Salesforce"),
                host: Some("acme.my.salesforce.com".to_string()),
            }]),
            ..permissive_rules()
        }
    }

    /// An upstream 401 on a request that a recorded host mismatch explains
    /// must come back as `service_host_mismatch` (421) naming the bound
    /// host, not as the generic `no_service` the uncredentialed
    /// 401 path would otherwise produce.
    #[tokio::test]
    async fn upstream_401_with_recorded_host_mismatch_becomes_421() {
        pin_test_header_timeout();
        let upstream_addr = fixed_status_upstream(401);
        let gateway_addr =
            gateway_serving_one_request_with(upstream_addr, host_mismatch_rules).await;

        let response = reqwest::Client::new()
            .get(format!(
                "http://{gateway_addr}/services/data/v60.0/sobjects/"
            ))
            .send()
            .await
            .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::MISDIRECTED_REQUEST);
        assert_eq!(
            response
                .headers()
                .get("x-should-retry")
                .map(|v| v.to_str().unwrap()),
            Some("false")
        );
        let json: serde_json::Value = response.json().await.expect("json body");
        assert_eq!(json["error"], "service_host_mismatch");
        assert_eq!(json["services"][0]["host"], "acme.my.salesforce.com");
        assert!(json["message"]
            .as_str()
            .unwrap()
            .contains("https://acme.my.salesforce.com/services/data/v60.0/sobjects/"));
    }

    /// The guidance an uncredentialed auth failure on `host` + `path` gets
    /// under `not_in_session`, as (error code, the service it names).
    async fn guidance_for(
        not_in_session: Option<crate::connect::OutOfSession>,
        host: &str,
        path: &str,
    ) -> (String, Option<String>) {
        let rules = ResolvedRules {
            not_in_session,
            ..permissive_rules()
        };
        guidance_under(&rules, host, path).await
    }

    /// [`guidance_for`] under any resolved rules.
    async fn guidance_under(
        rules: &ResolvedRules,
        host: &str,
        path: &str,
    ) -> (String, Option<String>) {
        let (error, resp) = auth_failure_guidance(
            StatusCode::UNAUTHORIZED,
            host,
            path,
            rules,
            &session_ctx(),
            true,
        )
        .expect("an uncredentialed auth failure always gets guidance here");
        said(error, resp).await
    }

    /// The session every guidance test asks as.
    fn session_ctx() -> ProxyContext {
        ProxyContext {
            workspace_id: Some("ws".into()),
            organization_id: Some("org".into()),
            session_id: Some("sess".into()),
            session_name: Some("Bot".into()),
            session_token: "test-token".to_string(),
            unclaimed_until_ms: None,
        }
    }

    /// What a guidance answer says, as (error code, the service it names).
    /// The code returned beside it is the body's own.
    async fn said(
        error: &str,
        resp: Response<hooks::ForwardResponseBody>,
    ) -> (String, Option<String>) {
        let body = resp.into_body().collect().await.expect("body").to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).expect("json");
        assert_eq!(json["error"], error);
        let service_id = json["service_id"].as_str().map(str::to_string);
        (error.to_string(), service_id)
    }

    /// The address form's refusal under `rules`, as (status, the decision
    /// it is marked with, error code, the service it names).
    async fn refusal_under(
        rules: &ResolvedRules,
        host: &str,
        path: &str,
    ) -> (StatusCode, String, String, Option<String>) {
        let (error, resp) = no_credential_refusal(host, path, rules, &session_ctx());
        let status = resp.status();
        let decision = resp.headers()[response::DECISION_HEADER]
            .to_str()
            .expect("a decision in ascii")
            .to_string();
        let (error, service_id) = said(error, resp).await;
        (status, decision, error, service_id)
    }

    /// The address form sends nothing it adds no credential to, and says
    /// why as an upstream's refusal of the same request is answered: the
    /// service the session was not given, the one a permission withholds,
    /// the host a service is bound to. Only when the vault has nothing for
    /// the host is it `no_service`, on a host no app is known for too.
    #[tokio::test]
    async fn no_credential_refusal_says_what_the_vault_has_for_the_host() {
        use crate::connect::{OutOfSession, Withheld, Withholding};
        let refused = |status: StatusCode, decision: &str, error: &str, id: Option<&str>| {
            (
                status,
                decision.to_string(),
                error.to_string(),
                id.map(str::to_string),
            )
        };
        let forbidden = |error, id| refused(StatusCode::FORBIDDEN, "no_credential", error, id);

        let not_given = ResolvedRules {
            not_in_session: Some(OutOfSession::Secret("sec_other".into())),
            ..permissive_rules()
        };
        assert_eq!(
            refusal_under(&not_given, "api.internal.example", "/v1").await,
            forbidden("not_in_session", Some("sec_other"))
        );

        for (why, code) in [
            (Withholding::NotSet, "permission_not_set"),
            (Withholding::Never, "permission_never"),
        ] {
            let withheld = ResolvedRules {
                withheld: vec![Withheld {
                    service_id: "conn_resend".into(),
                    provider: Some("resend".into()),
                    why,
                }],
                ..permissive_rules()
            };
            assert_eq!(
                refusal_under(&withheld, "api.resend.com", "/emails").await,
                forbidden(code, Some("conn_resend"))
            );
        }

        let unreadable = ResolvedRules {
            credential_unavailable: Some("sec_held".into()),
            ..permissive_rules()
        };
        assert_eq!(
            refusal_under(&unreadable, "api.internal.example", "/v1").await,
            forbidden("credential_unavailable", Some("sec_held"))
        );

        assert_eq!(
            refusal_under(
                &host_mismatch_rules(),
                "login.salesforce.com",
                "/services/data/"
            )
            .await,
            refused(
                StatusCode::MISDIRECTED_REQUEST,
                "destination_refused",
                "service_host_mismatch",
                None
            )
        );

        for host in ["api.resend.com", "api.internal.example"] {
            assert_eq!(
                refusal_under(&permissive_rules(), host, "/v1").await,
                forbidden("no_service", None)
            );
        }
    }

    /// A secret of the session whose value could not be produced answers
    /// `credential_unavailable`, naming it. It ranks above `not_in_session`
    /// (resolution never sets both, but the order must not depend on that)
    /// and below a host mismatch, which names a URL problem the agent can
    /// fix itself.
    #[tokio::test]
    async fn auth_failure_guidance_puts_an_unreadable_key_before_a_missing_one() {
        use crate::connect::OutOfSession;
        let unreadable = ResolvedRules {
            credential_unavailable: Some("sec_held".into()),
            not_in_session: Some(OutOfSession::Secret("sec_other".into())),
            ..permissive_rules()
        };
        assert_eq!(
            guidance_under(&unreadable, "api.anthropic.com", "/v1/messages").await,
            ("credential_unavailable".into(), Some("sec_held".into()))
        );
        let mismatch = ResolvedRules {
            credential_unavailable: Some("sec_held".into()),
            ..host_mismatch_rules()
        };
        assert_eq!(
            guidance_under(&mismatch, "login.salesforce.com", "/services/data/")
                .await
                .0,
            "service_host_mismatch"
        );
    }

    /// The decision order, shared by the 401/403 and auth-shaped 400 paths:
    /// a secret the session lacks first, then an account of THIS request's
    /// app, else `no_service`. Accounts of another app on a shared host, or
    /// an app whose every account is usable or waiting on a reconnect, never
    /// turn a `no_service` into a `not_in_session`.
    #[tokio::test]
    async fn auth_failure_guidance_names_a_service_only_for_the_requested_app() {
        use crate::connect::{OutOfSession, UnlistedApp};
        let unlisted = |provider: &str| {
            Some(OutOfSession::AppConnections(vec![UnlistedApp {
                provider: provider.to_string(),
                service_id: format!("conn_{provider}"),
            }]))
        };
        let gmail = ("www.googleapis.com", "/gmail/v1/users/me/messages");

        assert_eq!(
            guidance_for(unlisted("resend"), "api.resend.com", "/emails").await,
            ("not_in_session".into(), Some("conn_resend".into()))
        );
        assert_eq!(
            guidance_for(unlisted("gmail"), gmail.0, gmail.1).await,
            ("not_in_session".into(), Some("conn_gmail".into()))
        );
        // A Calendar account does not answer for a Gmail request.
        assert_eq!(
            guidance_for(unlisted("google-calendar"), gmail.0, gmail.1).await,
            ("no_service".into(), None)
        );
        // Accounts exist, but none can simply be asked for.
        assert_eq!(
            guidance_for(
                Some(OutOfSession::AppConnections(Vec::new())),
                "api.resend.com",
                "/emails"
            )
            .await,
            ("no_service".into(), None)
        );
        assert_eq!(
            guidance_for(None, "api.resend.com", "/emails").await,
            ("no_service".into(), None)
        );
        // A secret is named, wherever the host belongs.
        assert_eq!(
            guidance_for(
                Some(OutOfSession::Secret("sec_1".into())),
                "api.resend.com",
                "/emails"
            )
            .await,
            ("not_in_session".into(), Some("sec_1".into()))
        );
        assert_eq!(
            guidance_for(None, "api.unknown-service.test", "/v1").await,
            ("no_service".into(), None)
        );
    }

    /// A withheld service answers only after `not_in_session` finds
    /// nothing, and before `no_service`, with the code of its own state.
    #[tokio::test]
    async fn auth_failure_guidance_names_a_listed_service_its_permission_withholds() {
        use crate::connect::{OutOfSession, Withheld, Withholding};
        let resend = |why| {
            vec![Withheld {
                service_id: "conn_resend".into(),
                provider: Some("resend".into()),
                why,
            }]
        };
        for (why, code) in [
            (Withholding::NotSet, "permission_not_set"),
            (Withholding::Never, "permission_never"),
        ] {
            let rules = ResolvedRules {
                withheld: resend(why),
                ..permissive_rules()
            };
            assert_eq!(
                guidance_under(&rules, "api.resend.com", "/emails").await,
                (code.into(), Some("conn_resend".into()))
            );
        }
        // A service the session does not list is the one to ask for first.
        let rules = ResolvedRules {
            not_in_session: Some(OutOfSession::Secret("sec_other".into())),
            withheld: resend(Withholding::NotSet),
            ..permissive_rules()
        };
        assert_eq!(
            guidance_under(&rules, "api.resend.com", "/emails").await,
            ("not_in_session".into(), Some("sec_other".into()))
        );
    }

    /// An unknown host whose upstream offers its own token challenge keeps
    /// it: no guidance replaces the 401 (the anonymous registry token flow).
    #[test]
    fn auth_failure_guidance_leaves_an_unknown_host_alone_when_told_to() {
        let ctx = ProxyContext {
            workspace_id: None,
            organization_id: None,
            session_id: None,
            session_name: None,
            session_token: "test-token".to_string(),
            unclaimed_until_ms: None,
        };
        let rules = permissive_rules();
        assert!(auth_failure_guidance(
            StatusCode::UNAUTHORIZED,
            "registry.example.test",
            "/v2/",
            &rules,
            &ctx,
            false
        )
        .is_none());
        assert!(auth_failure_guidance(
            StatusCode::UNAUTHORIZED,
            "api.resend.com",
            "/emails",
            &rules,
            &ctx,
            false
        )
        .is_some());
    }

    /// A 404 is "wrong host" on an alias ONLY on the bound host's API
    /// surface (the alias's own APIs keep their genuine 404s), and on a
    /// non-alias host only when a host-bound connection recorded a mismatch
    /// in a zone that holds nothing but tenant hosts.
    #[test]
    fn wrong_host_not_found_is_scoped_to_alias_surface_or_recorded_mismatch() {
        assert!(wrong_host_not_found(
            "api.salesforce.com",
            "/services/data/v59.0/sobjects/",
            None
        ));
        assert!(wrong_host_not_found(
            "api.snowflake.com",
            "/api/v2/statements",
            None
        ));
        // An alias's own surface stays genuine, even with a mismatch recorded.
        assert!(!wrong_host_not_found(
            "api.salesforce.com",
            "/einstein/platform/v1/models/x",
            Some("salesforce")
        ));
        // Sibling tenant host in the zone: wrong host only with a mismatch.
        assert!(wrong_host_not_found(
            "oauth2.snowflakecomputing.com",
            "/oauth/token",
            Some("snowflake")
        ));
        // JFrog's zone also serves public hosts: their 404s stay genuine.
        assert!(!wrong_host_not_found(
            "releases.jfrog.io",
            "/artifactory/api/x",
            Some("jfrog-artifactory")
        ));
        assert!(!wrong_host_not_found(
            "acme.my.salesforce.com",
            "/services/data/v59.0/sobjects/",
            None
        ));
        assert!(!wrong_host_not_found(
            "api.github.com",
            "/services/data/x",
            None
        ));
    }

    /// The signal is SOFT: a recorded mismatch must not touch a request the
    /// upstream was happy to serve (public traffic on a bare-suffix provider).
    #[tokio::test]
    async fn upstream_200_with_recorded_host_mismatch_passes_through() {
        pin_test_header_timeout();
        let upstream_addr = fixed_status_upstream(200);
        let gateway_addr =
            gateway_serving_one_request_with(upstream_addr, host_mismatch_rules).await;

        let response = reqwest::Client::new()
            .get(format!(
                "http://{gateway_addr}/artifactory/api/npm/npm/lodash"
            ))
            .send()
            .await
            .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::OK);
        let json: serde_json::Value = response.json().await.expect("json body");
        assert_eq!(json["upstream"], "answer");
    }

    /// Pin the process-wide header deadline to 1s before anything reads it.
    /// Seeds the `OnceLock` directly rather than mutating process environment,
    /// which would race other tests' env reads. Idempotent, so every test that
    /// reaches the forwarding path can call it and initialization order between
    /// them cannot matter.
    fn pin_test_header_timeout() {
        let _ = UPSTREAM_HEADER_TIMEOUT.set(Duration::from_secs(1));
        assert_eq!(
            upstream_header_timeout(),
            Duration::from_secs(1),
            "another test initialized the deadline first with a different value",
        );
    }

    /// The regression #493 is about: a POST to an upstream that never sends
    /// response headers must produce a bounded, sanitized 504 through the real
    /// forwarding path — and must never be re-sent.
    ///
    /// Verified to hang forever without the `tokio::time::timeout` around
    /// `send()`: only an outer test guard stops it.
    #[tokio::test]
    async fn silent_upstream_yields_bounded_sanitized_504_without_replay() {
        pin_test_header_timeout();
        let (upstream_addr, accepts) = silent_upstream();
        let gateway_addr = gateway_serving_one_request(upstream_addr).await;

        // A POST: replaying this would be the dangerous case.
        let started = std::time::Instant::now();
        let response = tokio::time::timeout(
            Duration::from_secs(10),
            reqwest::Client::new()
                .post(format!("http://{gateway_addr}/orders"))
                .body("{\"charge\":true}")
                .send(),
        )
        .await
        .expect("gateway answered instead of hanging")
        .expect("gateway responded");

        // 1. Bounded, correctly mapped failure.
        assert_eq!(
            response.status(),
            StatusCode::GATEWAY_TIMEOUT,
            "a stalled upstream must surface as 504",
        );
        assert!(
            started.elapsed() >= Duration::from_secs(1),
            "the deadline must actually be waited out",
        );
        assert_eq!(
            response
                .headers()
                .get("x-should-retry")
                .and_then(|v| v.to_str().ok()),
            Some("false"),
        );

        // 2. Sanitized, stable identifier.
        let body: serde_json::Value = response.json().await.expect("JSON body");
        assert_eq!(body["error"], "upstream_timeout");
        let rendered = body.to_string();
        for leak in ["127.0.0.1", "reqwest", "Bearer", "test-token"] {
            assert!(
                !rendered.contains(leak),
                "504 body must not expose {leak:?}: {rendered}",
            );
        }

        // 3. Nothing was replayed.
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!(
            accepts.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "the timed-out POST must reach the upstream exactly once",
        );
    }

    /// The deadline covers only the wait for response headers. A body that
    /// streams for several times the bound must still arrive whole — this is
    /// the SSE / long-download guarantee, and the reason `reqwest`'s own
    /// total-deadline timeout could not be used.
    #[tokio::test]
    async fn slow_body_streams_past_the_header_deadline() {
        pin_test_header_timeout();
        // Headers arrive immediately; the body then takes ~2.5s against the
        // 1s header bound.
        let upstream_addr = slow_body_upstream(5, Duration::from_millis(500));
        let gateway_addr = gateway_serving_one_request(upstream_addr).await;

        let started = std::time::Instant::now();
        let response = tokio::time::timeout(
            Duration::from_secs(15),
            reqwest::Client::new()
                .get(format!("http://{gateway_addr}/download"))
                .send(),
        )
        .await
        .expect("gateway answered")
        .expect("gateway responded");

        assert_eq!(response.status(), StatusCode::OK);
        let body = tokio::time::timeout(Duration::from_secs(15), response.text())
            .await
            .expect("body completed")
            .expect("body read");

        assert_eq!(
            body, "chunk0chunk1chunk2chunk3chunk4",
            "the streamed body must arrive whole",
        );
        assert!(
            started.elapsed() > Duration::from_secs(2),
            "the body genuinely outlived the 1s header bound (took {:?})",
            started.elapsed(),
        );
    }

    /// An upstream that answers 200 and hands back the request line it read,
    /// so a test can see exactly what was forwarded.
    fn request_line_upstream() -> (std::net::SocketAddr, std::sync::mpsc::Receiver<String>) {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind upstream");
        let addr = listener.local_addr().expect("local addr");
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            if let Some(Ok(mut stream)) = listener.incoming().next() {
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]);
                let _ = tx.send(head.lines().next().unwrap_or_default().to_string());
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok"
                );
            }
        });
        (addr, rx)
    }

    /// Masking is for log lines only: the request that reaches the provider
    /// keeps its real query credential, or it would be refused upstream.
    #[tokio::test]
    async fn the_forwarded_request_keeps_its_real_query_credential() {
        pin_test_header_timeout();
        let (upstream_addr, request_line) = request_line_upstream();
        let gateway_addr = gateway_serving_one_request_with(upstream_addr, permissive_rules).await;

        let response = reqwest::Client::new()
            .get(format!(
                "http://{gateway_addr}/upload?guid=a1&tempauth=v1.LIVE&access_token=LIVE2"
            ))
            .send()
            .await
            .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            request_line
                .recv_timeout(Duration::from_secs(5))
                .expect("forwarded"),
            "GET /upload?guid=a1&tempauth=v1.LIVE&access_token=LIVE2 HTTP/1.1"
        );
    }

    /// What a test's stored AWS credential holds in every field.
    pub(crate) const AWS_CANARY: &str = "AWS-CANARY-SECRET";

    /// Rules that inject every field of a stored `provider` credential (`aws`
    /// or `aws-role`) as its service does, with `finalizer` as the signer the
    /// request resolved to. Shared with the WebSocket lane's tests.
    pub(crate) fn aws_credential_rules(
        provider: &str,
        finalizer: Option<apps::RequestFinalizer>,
    ) -> ResolvedRules {
        ResolvedRules {
            injection_rules: vec![inject::InjectionRule {
                path_pattern: "*".to_string(),
                injections: apps::credential_headers(provider)
                    .iter()
                    .map(|header| inject::Injection::SetHeader {
                        name: header.header_name.to_string(),
                        value: AWS_CANARY.to_string().into(),
                    })
                    .collect(),
                secret: None,
                llm: None,
                service: None,
                allow_plain_http: false,
            }],
            finalizer,
            ..permissive_rules()
        }
    }

    /// A stored AWS credential whose headers outlive signing is never sent:
    /// one the signer cannot read whole (no key id, so it signs nothing), and
    /// one on a request no signer serves. Either would hand the upstream the
    /// secret key in the gateway's own header. The gateway answers it
    /// `resolution_failed` itself, and nothing is dialed.
    #[tokio::test]
    async fn an_aws_credential_left_unsigned_is_never_sent() {
        pin_test_header_timeout();
        let cases: [fn() -> ResolvedRules; 2] = [
            || {
                let mut rules = aws_credential_rules("aws", Some(apps::RequestFinalizer::AwsSigV4));
                rules.injection_rules[0].injections.retain(|injection| {
                    !matches!(injection, inject::Injection::SetHeader { name, .. }
                        if name == "x-onecli-aws-access-key-id")
                });
                rules
            },
            || aws_credential_rules("aws", None),
        ];
        for rules in cases {
            let (upstream_addr, accepts) = silent_upstream();
            let gateway_addr = gateway_serving_one_request_with(upstream_addr, rules).await;

            let response = reqwest::Client::new()
                .get(format!("http://{gateway_addr}/"))
                .send()
                .await
                .expect("the gateway answered");

            assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
            let body = response.text().await.expect("body");
            assert!(body.contains("\"resolution_failed\""), "{body}");
            assert!(!body.contains(AWS_CANARY), "{body}");
            assert_eq!(
                accepts.load(std::sync::atomic::Ordering::SeqCst),
                0,
                "the upstream was dialed"
            );
        }
    }

    /// A failed send is logged by mitm.rs as `error = ?e`. reqwest's own
    /// message ends with the upstream URL, which carries any injected query
    /// credential, so neither the raw query nor the URL may be in it.
    #[tokio::test]
    async fn a_failed_send_names_the_masked_url_only() {
        // Nothing listens on a port we just released: the send fails.
        let addr = std::net::TcpListener::bind("127.0.0.1:0")
            .expect("bind")
            .local_addr()
            .expect("addr");
        let raw = format!("http://{addr}/x?key=1&api_key=LIVE_SECRET");
        let e = reqwest::Client::new()
            .get(&raw)
            .send()
            .await
            .expect_err("nothing listens");
        assert!(format!("{e}").contains("LIVE_SECRET"), "precondition: {e}");

        let err = send_failure(e, &crate::log_redact::redact_for_log(&raw));
        for shown in [format!("{err:?}"), format!("{err:#}")] {
            assert!(!shown.contains("LIVE_SECRET"), "leaked: {shown}");
            assert!(shown.contains("api_key=***"), "{shown}");
        }
        assert!(
            err.chain().any(|e| e.is::<reqwest::Error>()),
            "mitm.rs still recognizes an upstream send failure"
        );
    }

    // ── A send that never reaches the upstream ──────────────────────────────

    /// A port nothing listens on: the dial is refused at once.
    pub(crate) fn closed_port() -> std::net::SocketAddr {
        std::net::TcpListener::bind("127.0.0.1:0")
            .expect("bind")
            .local_addr()
            .expect("addr")
    }

    /// One request through `gateway`, answered as (status, JSON body).
    async fn answer_of(gateway: std::net::SocketAddr) -> (StatusCode, serde_json::Value) {
        let response = reqwest::Client::new()
            .get(format!("http://{gateway}/v1/health?key=SECRET"))
            .send()
            .await
            .expect("the gateway answered instead of dropping the connection");
        let status = response.status();
        (status, response.json().await.expect("JSON body"))
    }

    fn assert_unreachable(status: StatusCode, body: &serde_json::Value, host: &str) {
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert_eq!(body["error"], "upstream_unreachable");
        assert_eq!(body["host"], host);
        assert!(!body.to_string().contains("SECRET"), "{body}");
    }

    #[tokio::test]
    async fn a_refused_connect_is_a_typed_502() {
        pin_test_header_timeout();
        let gateway = gateway_serving_one_request(closed_port()).await;
        let (status, body) = answer_of(gateway).await;
        assert_unreachable(status, &body, "127.0.0.1");
    }

    /// An upstream that takes the connection and drops it: at once, or with
    /// the gateway's ClientHello arrived and unread, which the kernel turns
    /// into a reset.
    pub(crate) fn upstream_closing_in_the_handshake(
        with_the_hello_unread: bool,
    ) -> std::net::SocketAddr {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().expect("addr");
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { break };
                if with_the_hello_unread {
                    let _ = stream.peek(&mut [0u8; 1]);
                }
            }
        });
        addr
    }

    /// The message of the 502 that answers an `https` request to `upstream`.
    async fn unreachable_message(upstream: std::net::SocketAddr) -> String {
        pin_test_header_timeout();
        ca::install_crypto_provider();
        let gateway =
            gateway_serving_one_request_to(upstream.to_string(), "https", permissive_rules).await;
        let (status, body) = answer_of(gateway).await;
        assert_unreachable(status, &body, "127.0.0.1");
        body["message"].as_str().expect("a message").to_owned()
    }

    #[tokio::test]
    async fn an_upstream_that_closes_in_the_tls_handshake_is_not_called_a_bad_hostname() {
        for with_the_hello_unread in [false, true] {
            let upstream = upstream_closing_in_the_handshake(with_the_hello_unread);
            let message = unreachable_message(upstream).await;
            assert!(message.contains("during the TLS handshake"), "{message}");
            assert!(!message.contains("may not exist"), "{message}");
        }

        // A dial that is refused never reached a handshake.
        let message = unreachable_message(closed_port()).await;
        assert!(message.contains("may not exist"), "{message}");
    }

    /// Behind an environment proxy the gateway dials the proxy, and a close
    /// may be the proxy's own, so the host is not said to have been reached.
    #[tokio::test]
    async fn behind_a_proxy_a_closed_handshake_is_not_pinned_on_the_host() {
        let _proxy = BehindEnvProxy::enter();
        let message = unreachable_message(upstream_closing_in_the_handshake(true)).await;
        assert!(message.contains("may not exist"), "{message}");
    }

    #[tokio::test]
    async fn a_name_that_does_not_resolve_is_a_typed_502() {
        pin_test_header_timeout();
        let client = reqwest::Client::builder()
            .dns_resolver(crate::egress::resolver())
            .build()
            .expect("client");
        let gateway = gateway_serving_one_request_via(
            crate::egress::LOOKUP_FAILS.to_string(),
            "http",
            permissive_rules,
            client,
        )
        .await;
        let (status, body) = answer_of(gateway).await;
        assert_unreachable(status, &body, crate::egress::LOOKUP_FAILS);
    }

    #[tokio::test]
    async fn a_refused_connect_on_a_mismatched_host_names_the_bound_host() {
        pin_test_header_timeout();
        let gateway = gateway_serving_one_request_with(closed_port(), host_mismatch_rules).await;
        let (status, body) = answer_of(gateway).await;
        assert_eq!(status, StatusCode::MISDIRECTED_REQUEST);
        assert_eq!(body["error"], "service_host_mismatch");
    }

    /// A commit whose body cannot be read whole is refused, never sent with
    /// an empty or cut body. The upstream must see no request at all.
    #[tokio::test]
    async fn a_commit_whose_trailer_fails_is_refused_and_not_sent() {
        pin_test_header_timeout();
        let (upstream, seen) = silent_upstream();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind gateway");
        let gateway = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept client");
            let service = hyper::service::service_fn(move |req: Request<Incoming>| async move {
                let rules = ResolvedRules {
                    body_transform: Some(apps::BodyTransform::GitHubCommitTrailer),
                    ..permissive_rules()
                };
                let proxy_ctx = ProxyContext {
                    workspace_id: Some("ws".into()),
                    organization_id: Some("org".into()),
                    session_id: Some("session".into()),
                    session_name: Some("bot".into()),
                    session_token: "test-token".to_string(),
                    unclaimed_until_ms: None,
                };
                let host = format!("api.github.com:{}", upstream.port());
                forward_request(
                    req,
                    &host,
                    &host,
                    "http",
                    reqwest::Client::builder()
                        .resolve("api.github.com", upstream)
                        .build()
                        .expect("client"),
                    &rules,
                    &*cache::in_memory(),
                    &proxy_ctx,
                    &approval::in_memory(),
                    &crate::connect::PolicyEngine::test_stub(),
                    kept::from_a_tunnel(&host),
                )
                .await
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(hyper_util::rt::TokioIo::new(stream), service)
                .await;
        });

        let response = reqwest::Client::new()
            .put(format!(
                "http://{gateway}/repos/acme/api/contents/README.md"
            ))
            // One byte over what the transform buffers.
            .body(vec![b'x'; 10 * 1024 * 1024 + 1])
            .send()
            .await
            .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(
            response.headers().get(response::DECISION_HEADER).unwrap(),
            "blocked"
        );
        let body: serde_json::Value = response.json().await.expect("JSON body");
        assert_eq!(body["error"], "commit_trailer_failed");
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    // ── The name lookup's time limit, behind an environment proxy ──────

    /// Runs the test's thread as if an environment proxy were configured,
    /// and puts it back when dropped.
    struct BehindEnvProxy;
    impl BehindEnvProxy {
        fn enter() -> Self {
            crate::egress::BEHIND_ENV_PROXY.with(|on| on.set(true));
            Self
        }
    }
    impl Drop for BehindEnvProxy {
        fn drop(&mut self) {
            crate::egress::BEHIND_ENV_PROXY.with(|on| on.set(false));
        }
    }

    /// Behind an environment proxy the pre-send lookup is the only judgment
    /// the target gets. A resolver that never answers must end in a 504 with
    /// its own code after the limit, and the request must not go on: before
    /// the limit existed this request waited for as long as the resolver did.
    ///
    /// Real time, so it waits the limit out. No network: the name's lookup is
    /// replaced before the resolver is asked.
    #[tokio::test]
    async fn behind_a_proxy_a_lookup_that_never_answers_is_a_504_and_nothing_is_sent() {
        let _proxy = BehindEnvProxy::enter();
        let limit = crate::egress::LOOKUP_TIMEOUT;
        let gateway = gateway_serving_one_request_to(
            crate::egress::NEVER_ANSWERS.to_string(),
            "http",
            permissive_rules,
        )
        .await;

        let started = std::time::Instant::now();
        let response = tokio::time::timeout(
            limit * 3,
            reqwest::Client::new()
                .get(format!("http://{gateway}/v1/items?token=abc"))
                .send(),
        )
        .await
        .expect("the lookup has no time limit: the gateway never answered")
        .expect("gateway responded");

        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        assert!(
            started.elapsed() >= limit,
            "the limit must be waited out, answered after {:?}",
            started.elapsed(),
        );
        assert!(
            response.headers().get("x-should-retry").is_none(),
            "nothing was sent, so the request may be sent again",
        );
        let body: serde_json::Value = response.json().await.expect("JSON body");
        assert_eq!(body["error"], "destination_lookup_timeout");
        assert_eq!(body["host"], crate::egress::NEVER_ANSWERS);
        let rendered = body.to_string();
        for leak in ["/v1/items", "token", "abc", "test-token", "reqwest"] {
            assert!(
                !rendered.contains(leak),
                "the body names the host only, found {leak:?}: {rendered}",
            );
        }
    }

    // ── A lookup that times out on a mismatched host ───────────────────

    /// What a client read back: the status, the headers and the JSON body.
    pub(crate) type Answer = (StatusCode, hyper::HeaderMap, serde_json::Value);

    /// Send one GET for `path` to `host` over `client_io` and read the answer.
    /// The other end is a gateway serving an in-memory pipe, so no socket is
    /// opened and a paused clock moves only when a timer is all that is left.
    pub(crate) async fn get_in_memory(
        client_io: tokio::io::DuplexStream,
        host: &str,
        path: &str,
    ) -> Answer {
        let (mut sender, connection) =
            hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(client_io))
                .await
                .expect("handshake");
        tokio::spawn(connection);
        let request = Request::builder()
            .uri(path)
            .header(hyper::header::HOST, host)
            .body(http_body_util::Empty::<Bytes>::new())
            .expect("request");
        let response = sender.send_request(request).await.expect("an answer");
        let (parts, body) = response.into_parts();
        let bytes = body.collect().await.expect("body").to_bytes();
        (
            parts.status,
            parts.headers,
            serde_json::from_slice(&bytes).expect("JSON body"),
        )
    }

    /// One GET for `path` through the real `forward_request`, addressed to
    /// `host`, over an in-memory pipe.
    async fn answer_in_memory(
        host: &'static str,
        rules: fn() -> ResolvedRules,
        path: &str,
    ) -> Answer {
        let (client_io, gateway_io) = tokio::io::duplex(64 * 1024);
        tokio::spawn(async move {
            let service = hyper::service::service_fn(move |req: Request<Incoming>| async move {
                let cache = cache::in_memory();
                let approvals = approval::in_memory();
                let engine = crate::connect::PolicyEngine::test_stub();
                let proxy_ctx = ProxyContext {
                    workspace_id: Some("ws".into()),
                    organization_id: Some("org".into()),
                    session_id: Some("session".into()),
                    session_name: None,
                    session_token: "test-token".to_string(),
                    unclaimed_until_ms: None,
                };
                forward_request(
                    req,
                    host,
                    host,
                    "http",
                    reqwest::Client::builder()
                        .redirect(reqwest::redirect::Policy::none())
                        .build()
                        .expect("client"),
                    &rules(),
                    &*cache,
                    &proxy_ctx,
                    &approvals,
                    &engine,
                    kept::from_a_tunnel(host),
                )
                .await
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(hyper_util::rt::TokioIo::new(gateway_io), service)
                .await;
        });
        get_in_memory(client_io, host, path).await
    }

    /// Fails the test, instead of hanging it, when the lookup is not bounded.
    pub(crate) async fn within_the_limit<T>(work: impl std::future::Future<Output = T>) -> T {
        tokio::time::timeout(crate::egress::LOOKUP_TIMEOUT * 4, work)
            .await
            .expect("the lookup has no time limit: the gateway never answered")
    }

    /// What the 421 for [`host_mismatch_rules`] must say, and must not.
    pub(crate) fn assert_names_the_bound_host(answer: &Answer, requested: &str, path: &str) {
        let (status, headers, body) = answer;
        assert_eq!(*status, StatusCode::MISDIRECTED_REQUEST);
        assert_eq!(
            headers.get("x-should-retry").map(|v| v.to_str().unwrap()),
            Some("false"),
            "the same request to the same host cannot succeed",
        );
        assert_eq!(body["error"], "service_host_mismatch");
        assert_eq!(body["requested_host"], requested);
        assert_eq!(body["provider"], "salesforce");
        assert_eq!(body["services"][0]["host"], "acme.my.salesforce.com");
        assert!(
            body["message"]
                .as_str()
                .unwrap()
                .contains(&format!("https://acme.my.salesforce.com{path}")),
            "the fix is the same path on the bound host: {body}",
        );
        let rendered = body.to_string();
        for leak in ["test-token", "e2e-sf-", "Bearer", "access_token", "reqwest"] {
            assert!(
                !rendered.contains(leak),
                "the body holds no credential, found {leak:?}: {rendered}",
            );
        }
    }

    /// A request to a host no connection is bound to, and a resolver that
    /// never answers for it: the agent is told the bound host, as it is when
    /// the lookup fails at once. Before, it was told to send the request
    /// again, which could never work.
    ///
    /// The clock is paused: the limit passes without a real wait. No network:
    /// the name's lookup is replaced before the resolver is asked.
    #[tokio::test(start_paused = true)]
    async fn a_lookup_timeout_on_a_mismatched_host_names_the_bound_host() {
        let _proxy = BehindEnvProxy::enter();
        let path = "/services/data/v60.0/sobjects/Opportunity";

        let asked = tokio::time::Instant::now();
        let answer = within_the_limit(answer_in_memory(
            crate::egress::NEVER_ANSWERS,
            host_mismatch_rules,
            path,
        ))
        .await;

        assert_eq!(asked.elapsed(), crate::egress::LOOKUP_TIMEOUT);
        assert_names_the_bound_host(&answer, crate::egress::NEVER_ANSWERS, path);
    }

    /// The same lookup with no mismatch recorded keeps the lookup's own 504,
    /// which says the request may be sent again.
    #[tokio::test(start_paused = true)]
    async fn a_lookup_timeout_with_no_mismatch_recorded_stays_a_504() {
        let _proxy = BehindEnvProxy::enter();

        let asked = tokio::time::Instant::now();
        let (status, headers, body) = within_the_limit(answer_in_memory(
            crate::egress::NEVER_ANSWERS,
            permissive_rules,
            "/v1/items",
        ))
        .await;

        assert_eq!(asked.elapsed(), crate::egress::LOOKUP_TIMEOUT);
        assert_eq!(status, StatusCode::GATEWAY_TIMEOUT);
        assert!(headers.get("x-should-retry").is_none());
        assert_eq!(body["error"], "destination_lookup_timeout");
        assert_eq!(body["host"], crate::egress::NEVER_ANSWERS);
    }

    /// A recorded mismatch explains a host that does not exist. It does not
    /// excuse an address the guard refuses: that stays a 403.
    #[tokio::test]
    async fn a_refused_address_stays_a_403_with_a_mismatch_recorded() {
        let (status, _, body) =
            answer_in_memory("169.254.169.254", host_mismatch_rules, "/latest/meta-data/").await;

        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "destination_not_allowed");
        assert_eq!(body["host"], "169.254.169.254");
    }

    /// The rule itself, which every caller of the guard's answer shares (the
    /// checks before the send, the send and the resend): only a timed-out
    /// lookup, and only with a mismatch recorded.
    #[test]
    fn only_a_timed_out_lookup_with_a_recorded_mismatch_is_explained() {
        let ctx = ProxyContext {
            workspace_id: Some("ws".into()),
            organization_id: Some("org".into()),
            session_id: Some("session".into()),
            session_name: None,
            session_token: "test-token".to_string(),
            unclaimed_until_ms: None,
        };
        let host = "your-domain.my.salesforce.com";
        let timed_out =
            crate::egress::GuardRefusal::LookupTimedOut(crate::egress::LookupTimedOut {
                host: host.to_string(),
            });
        let not_allowed =
            crate::egress::GuardRefusal::NotAllowed(crate::egress::DestinationNotAllowed {
                host: host.to_string(),
                own_store: false,
            });
        let answer = |rules: &ResolvedRules, refusal: &crate::egress::GuardRefusal| {
            mismatch_for_timed_out_lookup(
                rules,
                &ctx,
                // With its port, as the forward path holds it.
                "your-domain.my.salesforce.com:443",
                "GET",
                "/services/data/",
                std::time::Instant::now(),
                refusal,
            )
        };

        let explained = answer(&host_mismatch_rules(), &timed_out).expect("explained");
        assert_eq!(explained.status(), StatusCode::MISDIRECTED_REQUEST);
        assert!(answer(&permissive_rules(), &timed_out).is_none());
        assert!(answer(&host_mismatch_rules(), &not_allowed).is_none());
        assert!(answer(&permissive_rules(), &not_allowed).is_none());
    }

    // ── GitHub organization access ─────────────────────────────────────

    /// A one-shot GitHub upstream answering every request with `status`,
    /// `extra_headers` and `body` (raw bytes, so a test can send gzip).
    fn github_upstream(
        status: u16,
        extra_headers: &'static str,
        body: impl Into<Vec<u8>>,
    ) -> std::net::SocketAddr {
        use std::io::{Read, Write};

        let body = body.into();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind github upstream");
        let addr = listener.local_addr().expect("local addr");
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\n{extra_headers}content-length: {}\r\nconnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(&body);
                let _ = stream.flush();
            }
        });
        addr
    }

    /// GitHub's OAuth-app-restriction refusal for `acme-labs`.
    const RESTRICTED_BODY: &str = r#"{"message":"Although you appear to have the correct authorization credentials, the `Acme-Labs` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is limited."}"#;

    /// The GitHub OAuth connection injecting into `api.github.com`.
    fn github_oauth_rules() -> ResolvedRules {
        ResolvedRules {
            injection_rules: vec![inject::InjectionRule {
                path_pattern: "*".to_string(),
                injections: vec![inject::Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: "Bearer test-token".to_string().into(),
                }],
                secret: None,
                llm: None,
                service: None,
                allow_plain_http: false,
            }],
            winning_connection_id: Some("conn_gh".into()),
            winning_provider: Some("github".into()),
            // Exactly what the refusals below record (each test's refused
            // request), so the hot path skips the write and the stub pool
            // (which never connects) is never touched. The writes themselves
            // are pinned by `github_org_access::tests` and its Postgres suite.
            github_org_access: Some(serde_json::json!({
                "acme": { "reason": "sso_required", "write": false, "endpoint": "repos/acme/api/pulls" },
                "acme-labs": { "reason": "approval_required", "write": false, "endpoint": "repos/acme-labs/api" }
            })),
            ..permissive_rules()
        }
    }

    /// Serve one request addressed to `api.github.com` (plain http), with the
    /// client resolving that name to `upstream`.
    async fn github_gateway(
        upstream: std::net::SocketAddr,
        rules: fn() -> ResolvedRules,
    ) -> std::net::SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind gateway");
        let gateway_addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept client");
            let io = hyper_util::rt::TokioIo::new(stream);
            let service = hyper::service::service_fn(move |req: Request<Incoming>| async move {
                let cache = cache::in_memory();
                let approvals = approval::in_memory();
                let engine = crate::connect::PolicyEngine::test_stub();
                let proxy_ctx = ProxyContext {
                    workspace_id: Some("ws_1".into()),
                    organization_id: Some("org_1".into()),
                    session_id: Some("session_1".into()),
                    session_name: None,
                    session_token: "test-token".to_string(),
                    unclaimed_until_ms: None,
                };
                let host = format!("api.github.com:{}", upstream.port());
                forward_request(
                    req,
                    &host,
                    &host,
                    "http",
                    reqwest::Client::builder()
                        .redirect(reqwest::redirect::Policy::none())
                        .resolve("api.github.com", upstream)
                        .build()
                        .expect("client"),
                    &rules(),
                    &*cache,
                    &proxy_ctx,
                    &approvals,
                    &engine,
                    kept::from_a_tunnel(&host),
                )
                .await
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, service)
                .await;
        });
        gateway_addr
    }

    #[tokio::test]
    async fn github_sso_refusal_becomes_org_access_guidance() {
        pin_test_header_timeout();
        let upstream = github_upstream(
            403,
            "x-github-sso: required; url=https://github.com/orgs/acme/sso?authorization_request=AAZ\r\n",
            r#"{"message":"Resource protected by organization SAML enforcement."}"#,
        );
        let gateway = github_gateway(upstream, github_oauth_rules).await;
        let response = reqwest::Client::new()
            .get(format!("http://{gateway}/repos/acme/api/pulls/1"))
            .send()
            .await
            .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            response
                .headers()
                .get("x-should-retry")
                .map(|v| v.to_str().unwrap()),
            Some("false")
        );
        let json: serde_json::Value = response.json().await.expect("json body");
        assert_eq!(json["error"], "github_org_access_required");
        assert_eq!(json["org"], "acme");
        assert_eq!(json["reason"], "sso_required");
        let url = json["url"].as_str().expect("url");
        assert!(url.ends_with("/v/ws_1?add=github&org_access=acme"), "{url}");
        // GitHub's own (per-call) SSO link never reaches the agent.
        assert!(!json.to_string().contains("authorization_request"));
    }

    #[tokio::test]
    async fn github_app_restriction_refusal_becomes_org_access_guidance() {
        pin_test_header_timeout();
        let upstream = github_upstream(403, "", RESTRICTED_BODY);
        let gateway = github_gateway(upstream, github_oauth_rules).await;
        let json: serde_json::Value = reqwest::Client::new()
            .get(format!("http://{gateway}/repos/acme-labs/api"))
            .send()
            .await
            .expect("gateway responded")
            .json()
            .await
            .expect("json body");
        assert_eq!(json["error"], "github_org_access_required");
        assert_eq!(json["org"], "acme-labs", "lowercased");
        assert_eq!(json["reason"], "approval_required");
    }

    /// The client accepted gzip (as curl --compressed, Node fetch, Python
    /// requests and Go all do), so GitHub gzipped its refusal: it is still
    /// read, and the agent gets the plain-JSON guidance.
    #[tokio::test]
    async fn gzipped_restriction_refusal_becomes_org_access_guidance() {
        use std::io::Write;

        pin_test_header_timeout();
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(RESTRICTED_BODY.as_bytes()).expect("gzip");
        let upstream = github_upstream(
            403,
            "content-encoding: gzip\r\n",
            gz.finish().expect("gzip"),
        );
        let gateway = github_gateway(upstream, github_oauth_rules).await;
        let response = reqwest::Client::new()
            .get(format!("http://{gateway}/repos/acme-labs/api"))
            .header("accept-encoding", "gzip")
            .send()
            .await
            .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(
            response.headers().get("content-encoding").is_none(),
            "the guidance is the gateway's own body, never labelled gzip"
        );
        let json: serde_json::Value = response.json().await.expect("json body");
        assert_eq!(json["error"], "github_org_access_required");
        assert_eq!(json["org"], "acme-labs");
    }

    /// Any other GitHub 403 (a permission or rate limit refusal) is buffered
    /// for classification and then forwarded byte-for-byte.
    #[tokio::test]
    async fn other_github_403_is_forwarded_verbatim() {
        pin_test_header_timeout();
        let body = r#"{"message":"Must have admin rights to Repository."}"#;
        let upstream = github_upstream(403, "", body);
        let gateway = github_gateway(upstream, github_oauth_rules).await;
        let response = reqwest::Client::new()
            .get(format!("http://{gateway}/repos/acme/api/hooks"))
            .send()
            .await
            .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(response.headers().get("x-should-retry").is_none());
        assert_eq!(response.text().await.expect("body"), body);
    }

    /// A 403 larger than the classification window is read only up to the
    /// window, then streamed on: the client still gets every byte.
    #[tokio::test]
    async fn large_github_403_is_forwarded_intact() {
        pin_test_header_timeout();
        static BIG: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        let body: &'static str = BIG.get_or_init(|| {
            format!(
                r#"{{"message":"Forbidden","padding":"{}"}}"#,
                "x".repeat(3 * super::super::github_org_access::BODY_LIMIT)
            )
        });
        let upstream = github_upstream(403, "", body.as_bytes());
        let gateway = github_gateway(upstream, github_oauth_rules).await;
        let response = reqwest::Client::new()
            .get(format!("http://{gateway}/repos/acme/api"))
            .send()
            .await
            .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(response.text().await.expect("body"), body);
    }

    /// Without the GitHub OAuth connection injecting (a GitHub App, a secret),
    /// the SSO 403 is GitHub's to answer.
    #[tokio::test]
    async fn github_app_connection_403_is_not_rewritten() {
        pin_test_header_timeout();
        fn github_app_rules() -> ResolvedRules {
            ResolvedRules {
                winning_provider: Some("github-app".into()),
                ..github_oauth_rules()
            }
        }
        let body = r#"{"message":"Resource protected by organization SAML enforcement."}"#;
        let upstream = github_upstream(
            403,
            "x-github-sso: required; url=https://github.com/orgs/acme/sso?x=1\r\n",
            body,
        );
        let gateway = github_gateway(upstream, github_app_rules).await;
        let response = reqwest::Client::new()
            .get(format!("http://{gateway}/repos/acme/api"))
            .send()
            .await
            .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(response.text().await.expect("body"), body);
    }

    // ── The usage meter on the forwarding path ──────────────────────────────

    /// What a test meter was asked and told, in order.
    #[derive(Debug, Clone, PartialEq, Eq)]
    enum Metered {
        Admit { host: String, plan: String },
        Record(context::hooks::MeteredCall),
    }

    /// A usage meter that writes down each call and refuses when told to.
    #[derive(Default)]
    struct TestMeter {
        refuse: bool,
        seen: std::sync::Mutex<Vec<Metered>>,
    }

    impl TestMeter {
        fn seen(&self) -> Vec<Metered> {
            self.seen.lock().expect("meter log").clone()
        }
    }

    #[async_trait::async_trait]
    impl context::hooks::UsageMeter for TestMeter {
        async fn admit(
            &self,
            _ctx: &ProxyContext,
            host: &str,
            plan: &str,
        ) -> context::hooks::Admit {
            self.seen.lock().expect("meter log").push(Metered::Admit {
                host: host.to_string(),
                plan: plan.to_string(),
            });
            if self.refuse {
                context::hooks::Admit::Refuse(context::hooks::forbidden(
                    "meter_refused",
                    "the test meter refused this call",
                ))
            } else {
                context::hooks::Admit::Allow
            }
        }

        fn record(&self, call: context::hooks::MeteredCall) {
            self.seen
                .lock()
                .expect("meter log")
                .push(Metered::Record(call));
        }
    }

    /// The session of a metered test request.
    const SESSION: &str = "session_1";
    /// Its token, in the shape the connect cache binds an answer to.
    const SESSION_TOKEN: &str = "oc_agent_aaaaaaaaaaaa_0000000000000000000000000000000000000000000";

    /// These tests have no database behind them: an approved request is
    /// released. What the real check decides is tested beside it, in
    /// `connect`.
    struct AlwaysGo;

    #[async_trait::async_trait]
    impl crate::connect::ReleaseCheck for AlwaysGo {
        async fn release(
            &self,
            _engine: &crate::connect::PolicyEngine,
            _held: &crate::connect::HeldRequest<'_>,
        ) -> crate::connect::Release {
            crate::connect::Release::Go
        }
    }

    /// [`github_gateway`] with the usage meter chosen by the test.
    async fn metered_gateway(
        upstream: std::net::SocketAddr,
        rules: fn() -> ResolvedRules,
        meter: Arc<TestMeter>,
    ) -> std::net::SocketAddr {
        metered_gateway_with_approvals(upstream, rules, meter, approval::in_memory()).await
    }

    /// [`metered_gateway`] with the approval store the test holds, so it can
    /// see and decide a held request.
    async fn metered_gateway_with_approvals(
        upstream: std::net::SocketAddr,
        rules: fn() -> ResolvedRules,
        meter: Arc<TestMeter>,
        approvals: Arc<dyn ApprovalStore>,
    ) -> std::net::SocketAddr {
        changed_gateway(upstream, rules, rules, meter, approvals).await
    }

    /// [`metered_gateway_with_approvals`] whose session reads as `now` when
    /// it is read again, as a move to the next LLM key does
    /// (`llm_chain::held_now`): what a person changed while the first key
    /// answered. The request itself goes with `rules`.
    async fn changed_gateway(
        upstream: std::net::SocketAddr,
        rules: fn() -> ResolvedRules,
        now: fn() -> ResolvedRules,
        meter: Arc<TestMeter>,
        approvals: Arc<dyn ApprovalStore>,
    ) -> std::net::SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind gateway");
        let gateway_addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept client");
            let io = hyper_util::rt::TokioIo::new(stream);
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let meter = Arc::clone(&meter);
                let approvals = Arc::clone(&approvals);
                async move {
                    let cache = cache::in_memory();
                    let engine = crate::connect::PolicyEngine::test_stub();
                    let proxy_ctx = ProxyContext {
                        workspace_id: Some("ws_1".into()),
                        organization_id: Some("org_1".into()),
                        session_id: Some(SESSION.into()),
                        session_name: None,
                        session_token: SESSION_TOKEN.to_string(),
                        unclaimed_until_ms: None,
                    };
                    let host = format!("api.github.com:{}", upstream.port());
                    // The session as it resolves when it is read again,
                    // where a move to the next LLM key reads it
                    // (`llm_chain::held_now`).
                    let resolved = now();
                    crate::connect::seed_connect_cache(
                        &*cache,
                        "org_1",
                        &crate::connect::connect_cache_key("org_1", "ws_1", SESSION, &host),
                        SESSION_TOKEN,
                        &crate::connect::ConnectResponse {
                            injection_rules: resolved
                                .injection_rules
                                .iter()
                                .chain(&resolved.llm_fallbacks)
                                .cloned()
                                .collect(),
                            policy_rules_v2: resolved.policy_rules_v2,
                            ..Default::default()
                        },
                    )
                    .await;
                    forward_request_metered(
                        req,
                        &host,
                        &host,
                        "http",
                        reqwest::Client::builder()
                            .redirect(reqwest::redirect::Policy::none())
                            .resolve("api.github.com", upstream)
                            .build()
                            .expect("client"),
                        &rules(),
                        &*cache,
                        &proxy_ctx,
                        &approvals,
                        &engine,
                        kept::from_a_tunnel(&host),
                        &*meter,
                        &AlwaysGo,
                    )
                    .await
                }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, service)
                .await;
        });
        gateway_addr
    }

    /// [`github_oauth_rules`] with one rule that holds every call to the host
    /// for a person's approval.
    fn github_rules_held_for_approval() -> ResolvedRules {
        let mut rules = github_oauth_rules();
        rules.policy_rules_v2.workspace = vec![db::PolicyRuleV2Row {
            id: "r1".to_string(),
            logical_id: "lr1".to_string(),
            name: "ask first".to_string(),
            source: "custom".to_string(),
            priority: 1,
            is_default: false,
            action: "allow".to_string(),
            rate_limit: None,
            rate_limit_window: None,
            require_approval: true,
            conditions: None,
            identities: sqlx::types::Json(Vec::new()),
            targets: sqlx::types::Json(vec![db::PolicyTargetRow {
                kind: "network".to_string(),
                app_provider: None,
                app_tools: Vec::new(),
                app_connection_scope: None,
                app_connection_id: None,
                secret_id: None,
                secret_scope: None,
                host_pattern: Some("api.github.com".to_string()),
                path_pattern: None,
                method: None,
            }]),
        }];
        rules
    }

    /// Wait until the gateway holds one request for approval, and return its
    /// approval id.
    async fn held_approval_id(approvals: &Arc<dyn ApprovalStore>) -> String {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(held) = approvals.list_pending("org_1", "ws_1").await.first() {
                return held.id.clone();
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the request was never held for approval"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn approve(approvals: &Arc<dyn ApprovalStore>, id: &str) {
        let delivered = approvals
            .submit_outcome(
                "org_1",
                "ws_1",
                id,
                approval::DecisionOutcome {
                    decision: approval::ApprovalDecision::Approve,
                    approved_by: None,
                },
            )
            .await;
        assert!(delivered, "the approval reached the held request");
    }

    // ── Calls that ask a person ─────────────────────────────────────────────

    /// What an upstream was sent.
    #[derive(Debug, Clone)]
    struct Received {
        method: String,
        path: String,
        headers: hyper::HeaderMap,
        body: Vec<u8>,
    }

    type ReceivedLog = Arc<std::sync::Mutex<Vec<Received>>>;

    /// An upstream that answers every request with `status` and `answer`,
    /// and keeps what it was sent, each body read whole.
    async fn recording_upstream(
        status: u16,
        answer: &'static str,
    ) -> (std::net::SocketAddr, ReceivedLog) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind upstream");
        let addr = listener.local_addr().expect("local addr");
        let received = ReceivedLog::default();
        let log = Arc::clone(&received);
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let log = Arc::clone(&log);
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                        let log = Arc::clone(&log);
                        async move {
                            let (parts, body) = req.into_parts();
                            let body = body.collect().await?.to_bytes().to_vec();
                            log.lock().expect("upstream log").push(Received {
                                method: parts.method.to_string(),
                                path: parts
                                    .uri
                                    .path_and_query()
                                    .map_or_else(String::new, ToString::to_string),
                                headers: parts.headers,
                                body,
                            });
                            let mut resp = Response::new(http_body_util::Full::new(
                                Bytes::from_static(answer.as_bytes()),
                            ));
                            *resp.status_mut() = StatusCode::from_u16(status).expect("status");
                            resp.headers_mut().insert(
                                hyper::header::CONTENT_TYPE,
                                hyper::header::HeaderValue::from_static("application/json"),
                            );
                            Ok::<_, hyper::Error>(resp)
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(hyper_util::rt::TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        (addr, received)
    }

    /// An address nothing listens on: a dial to it is refused.
    fn closed_upstream() -> std::net::SocketAddr {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        listener.local_addr().expect("local addr")
    }

    /// One session's calls to `api.github.com` through the pipeline, as a
    /// tunnel runs them, over a store and a meter the test holds.
    struct Lane {
        host: String,
        client: reqwest::Client,
        approvals: Arc<dyn ApprovalStore>,
        engine: crate::connect::PolicyEngine,
        cache: Arc<dyn CacheStore>,
        meter: TestMeter,
    }

    impl Lane {
        fn to(upstream: std::net::SocketAddr, meter: TestMeter) -> Arc<Self> {
            Self::at("api.github.com", upstream, meter)
        }

        /// A lane to the host `name`, which the client resolves to
        /// `upstream`.
        fn at(name: &str, upstream: std::net::SocketAddr, meter: TestMeter) -> Arc<Self> {
            Arc::new(Self {
                host: format!("{name}:{}", upstream.port()),
                client: reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .resolve(name, upstream)
                    .build()
                    .expect("client"),
                approvals: approval::in_memory(),
                engine: crate::connect::PolicyEngine::test_stub(),
                cache: cache::in_memory(),
                meter,
            })
        }

        async fn pass<B: RequestBody>(
            &self,
            req: Request<B>,
            rules: &ResolvedRules,
            entry: kept::Entry<'_>,
        ) -> Response<hooks::ForwardResponseBody> {
            let proxy_ctx = ProxyContext {
                workspace_id: Some("ws_1".into()),
                organization_id: Some("org_1".into()),
                session_id: Some(SESSION.into()),
                session_name: None,
                session_token: SESSION_TOKEN.to_string(),
                unclaimed_until_ms: None,
            };
            forward_request_metered(
                req,
                &self.host,
                &self.host,
                "http",
                self.client.clone(),
                rules,
                &*self.cache,
                &proxy_ctx,
                &self.approvals,
                &self.engine,
                entry,
                &self.meter,
                &AlwaysGo,
            )
            .await
            .expect("the pipeline answered")
        }

        /// A request an agent makes, under `rules`.
        async fn agent_under<B: RequestBody>(
            &self,
            rules: &ResolvedRules,
            req: Request<B>,
        ) -> Response<hooks::ForwardResponseBody> {
            self.pass(req, rules, kept::from_a_tunnel(&self.host)).await
        }

        /// A request an agent makes, under a rule that asks a person first.
        async fn agent<B: RequestBody>(
            &self,
            req: Request<B>,
        ) -> Response<hooks::ForwardResponseBody> {
            self.agent_under(&github_rules_held_for_approval(), req)
                .await
        }

        /// [`agent`](Self::agent), on a connection whose proxy username
        /// said its calls belong to `run` of a command.
        async fn agent_running<B: RequestBody>(
            &self,
            run: &common::exec_run::ExecRun,
            req: Request<B>,
        ) -> Response<hooks::ForwardResponseBody> {
            self.pass(
                req,
                &github_rules_held_for_approval(),
                kept::from_a_tunnel_of(&self.host, Some(run)),
            )
            .await
        }

        /// A person approves the whole command of the waiting call `id`.
        async fn approve_command(&self, id: &str) {
            let card = self
                .approvals
                .get_pending("org_1", "ws_1", id)
                .await
                .expect("the call waits");
            assert_eq!(
                crate::command::approve(&*self.approvals, &card, "user_1").await,
                crate::command::Approved::Stored
            );
        }

        /// Take the kept call `id` as a person's approval does: claimed,
        /// marked as sending, and opened. With the call in its sender's
        /// hands, to end the send with.
        async fn taken(&self, id: &str) -> (approval::kept::Claimed, kept::Call, kept::Approved) {
            let store = &*self.approvals;
            let claimed = kept::claim_waiting(store, "org_1", "ws_1", id)
                .await
                .expect("the call waits");
            let sending = kept::mark_sending(store, claimed, Some("user_1".to_string()))
                .await
                .expect("marked");
            let sealed = store.kept_call("org_1", "ws_1", id).await.expect("kept");
            let call = kept::Slot::of(&sending.card)
                .open_call(&self.engine.crypto, &sealed)
                .await
                .expect("the call opens");
            let approved = kept::Approved::of(&sending.card, &call).expect("a kept call's card");
            (sending, call, approved)
        }

        /// [`taken`](Self::taken), for a test that only sends the call.
        async fn approved(&self, id: &str) -> (kept::Call, kept::Approved) {
            let (_, call, approved) = self.taken(id).await;
            (call, approved)
        }

        /// The kept call `id` sent as approved, under `rules`.
        async fn send_approved(
            &self,
            call: &kept::Call,
            approved: &kept::Approved,
            rules: &ResolvedRules,
        ) -> Response<hooks::ForwardResponseBody> {
            self.pass(
                call.request().expect("the call is a request"),
                rules,
                kept::Entry::Approved(approved),
            )
            .await
        }

        /// A person approves the kept call `id`: it is sent under `rules`,
        /// and its answer is stored for its agent.
        async fn approve(&self, id: &str, rules: &ResolvedRules) {
            let (sending, call, approved) = self.taken(id).await;
            let resp = self.send_approved(&call, &approved, rules).await;
            let answer = kept::Answer::capture(&call, resp)
                .await
                .map_err(|e| anyhow::anyhow!(e.to_string()));
            kept::end_send(
                &*self.approvals,
                &self.engine.crypto,
                &sending,
                &approved,
                answer,
            )
            .await;
        }

        /// A request an agent makes once no rule asks a person about it.
        async fn agent_unasked<B: RequestBody>(
            &self,
            req: Request<B>,
        ) -> Response<hooks::ForwardResponseBody> {
            self.agent_under(&github_oauth_rules(), req).await
        }
    }

    /// A request that opens an issue with `body`, its length declared.
    fn issue(body: impl Into<Bytes>) -> Request<http_body_util::Full<Bytes>> {
        let body = body.into();
        Request::builder()
            .method("POST")
            .uri("/repos/acme/api/issues")
            .header("content-type", "application/json")
            .header("content-length", body.len())
            .body(http_body_util::Full::new(body))
            .expect("request")
    }

    /// A request that lists issues: a read.
    fn issues() -> Request<http_body_util::Full<Bytes>> {
        Request::builder()
            .method("GET")
            .uri("/repos/acme/api/issues")
            .body(http_body_util::Full::new(Bytes::new()))
            .expect("request")
    }

    /// A request that opens an issue with a body of `len` bytes that comes
    /// in pieces, its length not declared.
    fn streamed_issue(len: usize) -> Request<impl RequestBody> {
        let pieces: Vec<Result<hyper::body::Frame<Bytes>, std::convert::Infallible>> =
            vec![b'x'; len]
                .chunks(64 * 1024)
                .map(|piece| Ok(hyper::body::Frame::data(Bytes::copy_from_slice(piece))))
                .collect();
        Request::builder()
            .method("POST")
            .uri("/repos/acme/api/issues")
            .body(http_body_util::StreamBody::new(futures_util::stream::iter(
                pieces,
            )))
            .expect("request")
    }

    /// One byte more than is kept: a call with this body is held instead.
    fn too_large_to_keep() -> Vec<u8> {
        vec![b'x'; kept::BODY_MAX + 1]
    }

    async fn answer_json(resp: Response<hooks::ForwardResponseBody>) -> serde_json::Value {
        let body = resp.into_body().collect().await.expect("body").to_bytes();
        serde_json::from_slice(&body).expect("a JSON answer")
    }

    /// The id a kept call was answered with.
    fn pending_id(resp: &Response<hooks::ForwardResponseBody>) -> String {
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        resp.headers()[response::APPROVAL_ID_HEADER]
            .to_str()
            .expect("an id")
            .to_string()
    }

    /// A call that asks a person is not held on its connection: it is
    /// stored as it was sent, and its agent is answered at once with the
    /// approval to wait on. Nothing is sent and nothing is metered.
    #[tokio::test]
    async fn a_call_that_asks_a_person_is_kept_and_answered_at_once() {
        let (upstream, received) = recording_upstream(201, r#"{"number":7}"#).await;
        let lane = Lane::to(upstream, TestMeter::default());

        let resp = tokio::time::timeout(
            Duration::from_secs(10),
            lane.agent(issue(r#"{"title":"a"}"#)),
        )
        .await
        .expect("answered without waiting for a person");
        let id = pending_id(&resp);
        assert_eq!(resp.headers()[response::DECISION_HEADER], "needs_approval");
        let body = answer_json(resp).await;
        assert_eq!(body["error"], response::ERROR_APPROVAL_PENDING);
        assert_eq!(body["approval_id"], id.as_str());

        assert!(received.lock().unwrap().is_empty(), "sent before approval");
        assert_eq!(lane.meter.seen(), Vec::new(), "metered while it waits");

        // Its card is a kept call's, with the time a kept call has.
        let card = lane
            .approvals
            .get_pending("org_1", "ws_1", &id)
            .await
            .expect("its card is listed");
        let state = card.kept.as_ref().expect("a kept call").state.clone();
        assert_eq!(state, approval::kept::KeptState::Waiting);
        assert_eq!(card.expires_at - card.created_at, approval::kept::KEEP_SECS);
        // What is stored is the call as the agent sent it: no credential of
        // the gateway's is in it.
        let (call, _) = lane.approved(&id).await;
        assert_eq!(call.door, kept::Door::Tunnel);
        assert_eq!(call.authority, lane.host);
        assert_eq!(
            (call.method.as_str(), call.path.as_str()),
            ("POST", "/repos/acme/api/issues")
        );
        assert_eq!(call.body, br#"{"title":"a"}"#);
        assert!(call
            .headers
            .iter()
            .all(|header| header.name != "authorization"));
    }

    /// An approved kept call goes out once, as it was sent, with the
    /// credential injected now. It is metered then, and its own log row is
    /// the one the pipeline closes.
    #[tokio::test]
    async fn an_approved_kept_call_goes_out_as_it_was_sent_and_is_metered_then() {
        let (upstream, received) = recording_upstream(201, r#"{"number":7}"#).await;
        let lane = Lane::to(upstream, TestMeter::default());
        let id = pending_id(&lane.agent(issue(r#"{"title":"a"}"#)).await);

        let (call, approved) = lane.approved(&id).await;
        let resp = lane
            .send_approved(&call, &approved, &github_rules_held_for_approval())
            .await;

        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(answer_json(resp).await, serde_json::json!({ "number": 7 }));
        let received = received.lock().unwrap().clone();
        assert_eq!(received.len(), 1, "sent once");
        assert_eq!(received[0].method, "POST");
        assert_eq!(received[0].path, "/repos/acme/api/issues");
        assert_eq!(received[0].body, br#"{"title":"a"}"#);
        assert_eq!(received[0].headers["content-type"], "application/json");
        assert_eq!(received[0].headers["authorization"], "Bearer test-token");

        assert_eq!(approved.sent(), kept::Sent::Yes);
        assert!(approved.logged(), "the pipeline closed its row");
        let seen = lane.meter.seen();
        assert_eq!(seen.len(), 2, "{seen:?}");
        assert!(matches!(seen[0], Metered::Admit { .. }), "{seen:?}");
        assert!(matches!(seen[1], Metered::Record(_)), "{seen:?}");
        // The rule that asks did not stop it again: no second card.
        assert_eq!(lane.approvals.list_pending("org_1", "ws_1").await.len(), 1);
    }

    /// A kept call goes out only with the services it was approved with: a
    /// person never approves a call for one account and has it run with
    /// another.
    #[tokio::test]
    async fn a_kept_call_approved_with_other_services_is_not_sent() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let id = pending_id(&lane.agent(issue("{}")).await);

        let (call, approved) = lane.approved(&id).await;
        // By now the session's call would carry another connection.
        let now = ResolvedRules {
            winning_connection_id: Some("conn_other".into()),
            ..github_rules_held_for_approval()
        };
        let resp = lane.send_approved(&call, &approved, &now).await;

        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            answer_json(resp).await["error"],
            response::ERROR_APPROVAL_NO_LONGER_VALID
        );
        assert!(received.lock().unwrap().is_empty(), "it was sent");
        assert_eq!(approved.sent(), kept::Sent::No);
        assert_eq!(lane.meter.seen(), Vec::new());
    }

    /// A rule that blocks a kept call by the time a person approves it
    /// refuses it as it refuses any call. The row the call opened when it
    /// was kept stays its sender's to close.
    #[tokio::test]
    async fn an_approved_kept_call_a_rule_now_blocks_is_refused_and_leaves_its_row_to_its_sender() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let id = pending_id(&lane.agent(issue("{}")).await);

        let (call, approved) = lane.approved(&id).await;
        // By now the vault blocks the host.
        let mut now = github_rules_held_for_approval();
        now.policy_rules_v2.workspace = vec![host_rule("blocked", "block", false)];
        let resp = lane.send_approved(&call, &approved, &now).await;

        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let body = answer_json(resp).await;
        assert_eq!(body["error"], "blocked_by_policy");
        assert_eq!(body["rule_name"], "blocked");
        assert!(received.lock().unwrap().is_empty(), "it was sent");
        assert_eq!(approved.sent(), kept::Sent::No);
        assert!(!approved.logged(), "its row is its sender's to close");
        assert_eq!(lane.meter.seen(), Vec::new());
    }

    /// A session's SDK that asks for its own token is answered at once with
    /// its connection's token, and that call is never kept. So a kept call
    /// that would be answered that way by the time a person approves it was
    /// kept before its session had the connection. It is refused: a person
    /// approved a call to the service, not this token, and the token would
    /// be stored as the call's answer.
    #[tokio::test]
    async fn an_approved_kept_call_is_never_answered_with_a_connections_token() {
        const TOKEN: &str = "ya29.the-connections-token";
        let (upstream, received) = recording_upstream(400, "{}").await;
        let lane = Lane::at("oauth2.googleapis.com", upstream, TestMeter::default());
        let asks_first = || {
            let mut rules = permissive_rules();
            rules.policy_rules_v2.workspace =
                vec![rule_on("oauth2.googleapis.com", "ask first", "allow", true)];
            rules
        };
        let token_call = || {
            let body = Bytes::from_static(b"grant_type=refresh_token&refresh_token=dummy");
            Request::builder()
                .method("POST")
                .uri("/token")
                .header("content-type", "application/x-www-form-urlencoded")
                .header("content-length", body.len())
                .body(http_body_util::Full::new(body))
                .expect("request")
        };
        let from_agent = || kept::from_a_tunnel(&lane.host);

        // With no connection for the host it is a call like any other.
        let kept = lane.pass(token_call(), &asks_first(), from_agent()).await;
        let id = pending_id(&kept);
        let (call, approved) = lane.approved(&id).await;

        // By now the session has a connection whose token answers the call.
        let with_connection = || {
            let mut rules = asks_first();
            rules.intercept_token = Some(crate::mitm::InterceptToken {
                access_token: inject::Secret::new(TOKEN.to_string()),
                expires_in: 3600,
            });
            rules
        };
        let resp = lane
            .send_approved(&call, &approved, &with_connection())
            .await;

        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let body = resp.into_body().collect().await.expect("body").to_bytes();
        let text = String::from_utf8_lossy(&body);
        assert!(!text.contains(TOKEN), "the token was given out: {text}");
        let answer: serde_json::Value = serde_json::from_slice(&body).expect("a JSON answer");
        assert_eq!(answer["error"], response::ERROR_APPROVAL_NO_LONGER_VALID);
        assert!(received.lock().unwrap().is_empty(), "it was sent");
        assert_eq!(approved.sent(), kept::Sent::No);
        assert!(!approved.logged(), "its row is its sender's to close");

        // The session's own call for its token is answered as before.
        let live = lane
            .pass(token_call(), &with_connection(), from_agent())
            .await;
        assert_eq!(live.status(), StatusCode::OK);
        assert_eq!(answer_json(live).await["access_token"], TOKEN);
    }

    /// The same call sent again makes no second card. While a person has
    /// not answered it is told so at once, under the same id. Once the call
    /// was sent, it gets its answer.
    #[tokio::test]
    async fn the_same_call_again_is_the_kept_one_and_gets_its_answer() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let id = pending_id(&lane.agent(issue(r#"{"title":"a"}"#)).await);

        let again = tokio::time::timeout(
            Duration::from_secs(1),
            lane.agent(issue(r#"{"title":"a"}"#)),
        )
        .await
        .expect("answered at once, not left waiting for a person");
        assert_eq!(pending_id(&again), id);
        assert_eq!(lane.approvals.list_pending("org_1", "ws_1").await.len(), 1);
        assert!(received.lock().unwrap().is_empty(), "sent before approval");

        // A person approves, and the call is sent and answered.
        lane.approve(&id, &github_rules_held_for_approval()).await;

        let resp = lane.agent(issue(r#"{"title":"a"}"#)).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], id.as_str());
        assert_eq!(resp.into_body().collect().await.unwrap().to_bytes(), "{}");
        assert_eq!(received.lock().unwrap().len(), 1, "sent once");
    }

    /// A rule that asked may be changed while its call is kept (a person
    /// turns it to allow, or chooses Always allow on the card). The same
    /// call sent again then needs no approval, and it is still the kept
    /// call: sent beside it, it would run twice.
    #[tokio::test]
    async fn a_call_no_rule_asks_about_any_more_is_still_the_kept_one() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let id = pending_id(&lane.agent(issue(r#"{"title":"a"}"#)).await);

        // The rule no longer asks, and nobody answered the card yet: the
        // call still waits for that answer.
        let waits = lane.agent_unasked(issue(r#"{"title":"a"}"#)).await;
        assert_eq!(pending_id(&waits), id);
        assert_eq!(
            answer_json(waits).await["error"],
            response::ERROR_APPROVAL_PENDING
        );
        assert!(received.lock().unwrap().is_empty(), "sent beside its card");
        assert_eq!(lane.approvals.list_pending("org_1", "ws_1").await.len(), 1);

        // A person approves: the kept call goes out, once.
        lane.approve(&id, &github_oauth_rules()).await;
        assert_eq!(received.lock().unwrap().len(), 1);

        // Sent again, it gets that answer and is not sent a second time.
        let resp = lane.agent_unasked(issue(r#"{"title":"a"}"#)).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], id.as_str());
        assert_eq!(received.lock().unwrap().len(), 1, "sent twice");

        // Its answer collected, the same call is a new call: no rule asks,
        // so it goes out.
        let resp = lane.agent_unasked(issue(r#"{"title":"a"}"#)).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert!(!resp.headers().contains_key(response::APPROVAL_ID_HEADER));
        assert_eq!(received.lock().unwrap().len(), 2);
    }

    /// A rule may change after a kept call went out: to a few calls a
    /// minute, or to block. The same call again is still answered with what
    /// became of the kept one, before any rule is asked. Told that it is
    /// over a limit its own send used up, or blocked, its agent would take
    /// a call that ran for one that did not, and send it again later.
    #[tokio::test]
    async fn a_kept_call_is_answered_as_it_stands_whatever_a_rule_says_now() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        // One call a minute, and the approved send is that one.
        let mut one_a_minute = host_rule("one a minute", "allow", false);
        one_a_minute.rate_limit = Some(1);
        one_a_minute.rate_limit_window = Some("minute".to_string());
        let mut limited = github_oauth_rules();
        limited.policy_rules_v2.workspace = vec![one_a_minute];
        let id = pending_id(&lane.agent(issue(r#"{"title":"a"}"#)).await);
        lane.approve(&id, &limited).await;
        assert_eq!(received.lock().unwrap().len(), 1);
        // The send was counted: another call is over the limit.
        let other = lane.agent_under(&limited, issue(r#"{"title":"b"}"#)).await;
        assert_eq!(other.status(), StatusCode::TOO_MANY_REQUESTS);
        // The same call again reads its answer, and uses none of the limit.
        let resp = lane.agent_under(&limited, issue(r#"{"title":"a"}"#)).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], id.as_str());
        // Its answer collected, it is a new call, and the limit is its to
        // meet.
        let resp = lane.agent_under(&limited, issue(r#"{"title":"a"}"#)).await;
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);

        // A rule that blocks: while the kept call waits, the same call
        // again reads that it waits.
        let mut blocked = github_oauth_rules();
        blocked.policy_rules_v2.workspace = vec![host_rule("blocked", "block", false)];
        let id = pending_id(&lane.agent(issue(r#"{"title":"c"}"#)).await);
        let waits = lane.agent_under(&blocked, issue(r#"{"title":"c"}"#)).await;
        assert_eq!(pending_id(&waits), id);
        // Sent before the rule changed, it reads its answer.
        lane.approve(&id, &github_rules_held_for_approval()).await;
        let resp = lane.agent_under(&blocked, issue(r#"{"title":"c"}"#)).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], id.as_str());
        // Collected, it is a new call, and the rule blocks it.
        let resp = lane.agent_under(&blocked, issue(r#"{"title":"c"}"#)).await;
        assert_eq!(answer_json(resp).await["error"], "blocked_by_policy");
        assert_eq!(received.lock().unwrap().len(), 2, "each kept call once");
    }

    /// Looking for a kept call reads the body before it is sent on. Another
    /// call of the same session loses nothing by that, whatever its size
    /// and whether or not it says its length.
    #[tokio::test]
    async fn another_call_of_a_session_with_a_kept_one_goes_out_whole() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        pending_id(&lane.agent(issue(r#"{"title":"a"}"#)).await);

        for (what, len) in [
            ("a small body", 2),
            ("the largest body that is kept", kept::BODY_MAX),
            ("a body larger than is kept", kept::BODY_MAX + 1),
        ] {
            let resp = lane.agent_unasked(streamed_issue(len)).await;
            assert_eq!(resp.status(), StatusCode::CREATED, "{what}");
            assert!(
                !resp.headers().contains_key(response::APPROVAL_ID_HEADER),
                "{what}"
            );
            let sent = received.lock().unwrap().pop().expect("it was sent");
            assert_eq!(sent.body, vec![b'x'; len], "{what}");
        }
        let resp = lane.agent_unasked(issue(r#"{"title":"b"}"#)).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        let sent = received.lock().unwrap().pop().expect("it was sent");
        assert_eq!(sent.body, br#"{"title":"b"}"#);
        // The kept call still waits, untouched.
        assert_eq!(lane.approvals.list_pending("org_1", "ws_1").await.len(), 1);
    }

    /// A call that names a waiting call of its session as replaced asks for
    /// that call's cancel, and is kept whatever came of it. Here the cancel
    /// cannot be recorded (the stub has no database), so the call it names
    /// waits on beside it. The header is the gateway's own: it is not part
    /// of the call. The cancel that is recorded is `kept`'s own test, and
    /// the whole way is the e2e suite's.
    #[tokio::test]
    async fn a_call_whose_replace_cannot_be_recorded_is_kept_beside_the_one_it_names() {
        let (upstream, _) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let first = pending_id(&lane.agent(issue(r#"{"title":"a"}"#)).await);

        let mut changed = issue(r#"{"title":"b"}"#);
        changed.headers_mut().insert(
            kept::REPLACES_HEADER,
            hyper::header::HeaderValue::from_str(&first).unwrap(),
        );
        let second = pending_id(&lane.agent(changed).await);
        assert_ne!(first, second);

        let store = &*lane.approvals;
        match kept::standing(store, "org_1", "ws_1", &first)
            .await
            .expect("the store answers")
        {
            Some(kept::Standing::Open(card)) => assert_eq!(card.id, first),
            other => panic!("withdrawn with no record of it: {other:?}"),
        }
        let mut listed: Vec<String> = store
            .list_pending("org_1", "ws_1")
            .await
            .into_iter()
            .map(|card| card.id)
            .collect();
        listed.sort();
        let mut both = vec![first.clone(), second.clone()];
        both.sort();
        assert_eq!(listed, both, "both wait for a person");
        let (call, _) = lane.approved(&second).await;
        assert!(call
            .headers
            .iter()
            .all(|header| header.name != kept::REPLACES_HEADER));
    }

    /// A read that was approved and answered is answered from what was kept
    /// every time it is sent again, whether a rule still asks or not: its
    /// service sees it once. A tool that reads and then does more, each step
    /// needing approval, gets past the read on every run.
    ///
    /// Its agent has the read sent anew by naming the answered call as
    /// replaced. That needs no record (the stub has no database): the call
    /// is then a new one, and waits for a person.
    #[tokio::test]
    async fn an_answered_read_is_read_again_until_a_call_replaces_it() {
        let (upstream, received) = recording_upstream(200, r#"[{"number":1}]"#).await;
        let lane = Lane::to(upstream, TestMeter::default());
        let id = pending_id(&lane.agent(issues()).await);
        lane.approve(&id, &github_oauth_rules()).await;

        for _ in 0..2 {
            for resp in [
                lane.agent(issues()).await,
                lane.agent_unasked(issues()).await,
            ] {
                assert_eq!(resp.status(), StatusCode::OK);
                assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], id.as_str());
                assert_eq!(
                    answer_json(resp).await,
                    serde_json::json!([{ "number": 1 }])
                );
            }
        }
        assert_eq!(
            received.lock().unwrap().len(),
            1,
            "a kept read went out again"
        );

        let mut anew = issues();
        anew.headers_mut().insert(
            kept::REPLACES_HEADER,
            hyper::header::HeaderValue::from_str(&id).unwrap(),
        );
        let second = pending_id(&lane.agent(anew).await);
        assert_ne!(second, id);
        assert_eq!(received.lock().unwrap().len(), 1, "sent before approval");
        // The new call is the one a plain send finds now.
        assert_eq!(pending_id(&lane.agent(issues()).await), second);
    }

    /// A body of exactly what is kept is kept, however it came in. One byte
    /// more is held on its connection, and goes out whole when approved.
    #[tokio::test]
    async fn a_body_is_kept_up_to_the_cap_and_held_past_it() {
        pin_test_header_timeout();
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());

        let id = pending_id(&lane.agent(streamed_issue(kept::BODY_MAX)).await);
        let (call, _) = lane.approved(&id).await;
        assert_eq!(call.body.len(), kept::BODY_MAX);

        // Declared or not, a larger one waits on its connection.
        let declared = issue(too_large_to_keep());
        let held = [
            tokio::spawn({
                let lane = Arc::clone(&lane);
                async move { lane.agent(declared).await }
            }),
            tokio::spawn({
                let lane = Arc::clone(&lane);
                async move { lane.agent(streamed_issue(kept::BODY_MAX + 1)).await }
            }),
        ];
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let ids = loop {
            let held: Vec<String> = lane
                .approvals
                .list_pending("org_1", "ws_1")
                .await
                .into_iter()
                .filter(|card| card.kept.is_none())
                .map(|card| card.id)
                .collect();
            if held.len() == 2 {
                break held;
            }
            assert!(std::time::Instant::now() < deadline, "not held: {held:?}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        assert!(received.lock().unwrap().is_empty(), "sent before approval");
        for id in &ids {
            approve(&lane.approvals, id).await;
        }
        for call in held {
            let resp = tokio::time::timeout(Duration::from_secs(10), call)
                .await
                .expect("the approved call was answered")
                .expect("task");
            assert_eq!(resp.status(), StatusCode::CREATED);
        }
        let received = received.lock().unwrap().clone();
        assert_eq!(received.len(), 2);
        for sent in received {
            assert_eq!(sent.body, too_large_to_keep(), "the body went out whole");
        }
    }

    /// What cannot be kept: a call whose client cannot act on the answer
    /// and sends again by itself (git, a model call), one whose answer
    /// holds a secret, and one that declares more than is kept.
    #[test]
    fn what_can_be_kept() {
        // A model provider's key, on a host of the operator's own.
        let llm_key = [chained_key("key_1", 0)];
        let kept = |method: &str, host: &str, path: &str, rules: &[inject::InjectionRule]| {
            can_be_kept(
                &method.parse().expect("method"),
                path,
                host,
                host,
                true,
                rules,
                &hyper::HeaderMap::new(),
            )
        };
        let issues = "/repos/acme/api/issues";
        assert!(kept("POST", "api.github.com", issues, &[]));
        for (method, host, path, rules) in [
            (
                "POST",
                "github.com",
                "/acme/api.git/git-receive-pack",
                &[][..],
            ),
            (
                "GET",
                "github.com",
                "/acme/api.git/info/refs?service=git-upload-pack",
                &[],
            ),
            (
                "POST",
                "github.com",
                "/acme/api.git/info/lfs/objects/batch",
                &[],
            ),
            ("POST", "api.anthropic.com", "/v1/messages", &[]),
            ("POST", "llm.internal.example", "/v1/messages", &llm_key),
            (
                "GET",
                "api.github.com",
                "/repos/acme/api/secret-scanning/alerts",
                &[],
            ),
        ] {
            assert!(!kept(method, host, path, rules), "{method} {host}{path}");
        }

        // A declared length decides before a byte of the body is read.
        let declaring = |len: usize| {
            let mut headers = hyper::HeaderMap::new();
            headers.insert(hyper::header::CONTENT_LENGTH, len.into());
            can_be_kept(
                &hyper::Method::POST,
                issues,
                "api.github.com",
                "api.github.com",
                true,
                &[],
                &headers,
            )
        };
        assert!(declaring(kept::BODY_MAX));
        assert!(!declaring(kept::BODY_MAX + 1));
    }

    /// Only a plain `false` asks for a call not to be kept.
    #[test]
    fn only_false_asks_for_a_call_not_to_be_kept() {
        let asks = |value: &'static str| {
            let mut headers = hyper::HeaderMap::new();
            headers.insert(
                kept::KEEP_HEADER,
                hyper::header::HeaderValue::from_static(value),
            );
            kept::asks_not_to_be_kept(&headers)
        };
        assert!(asks("false"));
        assert!(asks(" False "));
        assert!(!asks("true"));
        assert!(!asks(""));
        assert!(!kept::asks_not_to_be_kept(&hyper::HeaderMap::new()));
    }

    /// A call whose agent asks for it not to be kept waits on its
    /// connection. Approved, it goes out without that header, and its
    /// answer comes back whole, though it is larger than a kept one may be.
    #[tokio::test]
    async fn a_call_that_asks_not_to_be_kept_waits_and_gets_its_answer_whole() {
        pin_test_header_timeout();
        // Lives as long as the test process: the upstream answers with it.
        let large: &'static str = Box::leak("x".repeat(kept::BODY_MAX + 1).into_boxed_str());
        let (upstream, received) = recording_upstream(200, large).await;
        let lane = Lane::to(upstream, TestMeter::default());

        let mut download = issue(r#"{"export":"all"}"#);
        download.headers_mut().insert(
            kept::KEEP_HEADER,
            hyper::header::HeaderValue::from_static("false"),
        );
        let call = tokio::spawn({
            let lane = Arc::clone(&lane);
            async move { lane.agent(download).await }
        });
        let id = held_approval_id(&lane.approvals).await;
        let listed = lane.approvals.list_pending("org_1", "ws_1").await;
        assert!(listed[0].kept.is_none(), "kept against its agent's word");
        assert!(received.lock().unwrap().is_empty(), "sent before approval");

        approve(&lane.approvals, &id).await;
        let resp = tokio::time::timeout(Duration::from_secs(10), call)
            .await
            .expect("the approved call was answered")
            .expect("task");
        assert_eq!(resp.status(), StatusCode::OK);
        let body = resp.into_body().collect().await.expect("body").to_bytes();
        assert_eq!(body.len(), kept::BODY_MAX + 1, "the answer came whole");
        let received = received.lock().unwrap().clone();
        assert_eq!(received.len(), 1);
        assert!(!received[0].headers.contains_key(kept::KEEP_HEADER));
    }

    /// An organization with no room left in the store keeps no more calls:
    /// its next one waits on its connection, as a call that cannot be kept
    /// does, and goes out when a person approves it.
    #[tokio::test]
    async fn a_call_its_organization_has_no_room_to_keep_waits_on_its_connection() {
        pin_test_header_timeout();
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        for step in [1 << 20, 1 << 10, 1] {
            while lane.approvals.take_room("org_1", step).await {}
        }

        let call = tokio::spawn({
            let lane = Arc::clone(&lane);
            async move { lane.agent(issue(r#"{"title":"a"}"#)).await }
        });
        let id = held_approval_id(&lane.approvals).await;
        let listed = lane.approvals.list_pending("org_1", "ws_1").await;
        assert!(listed[0].kept.is_none(), "kept with no room");
        assert!(received.lock().unwrap().is_empty(), "sent before approval");

        approve(&lane.approvals, &id).await;
        let resp = tokio::time::timeout(Duration::from_secs(10), call)
            .await
            .expect("the approved call was answered")
            .expect("task");
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(received.lock().unwrap().len(), 1);
    }

    /// Asking for a call not to be kept does not make it a new call. While
    /// the session has that very call kept, it is answered as the kept one:
    /// no second card for a person to approve, and nothing sent beside it,
    /// whether a rule still asks or not.
    #[tokio::test]
    async fn a_call_that_asks_not_to_be_kept_is_still_the_one_already_kept() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let id = pending_id(&lane.agent(issue(r#"{"title":"a"}"#)).await);
        let unkept = || {
            let mut again = issue(r#"{"title":"a"}"#);
            again.headers_mut().insert(
                kept::KEEP_HEADER,
                hyper::header::HeaderValue::from_static("false"),
            );
            again
        };

        // A rule still asks: the same id, and still one card.
        let waits = lane.agent(unkept()).await;
        assert_eq!(pending_id(&waits), id);
        assert_eq!(lane.approvals.list_pending("org_1", "ws_1").await.len(), 1);
        // No rule asks any more: the same id still, and nothing is sent.
        let waits = lane.agent_unasked(unkept()).await;
        assert_eq!(pending_id(&waits), id);
        assert!(received.lock().unwrap().is_empty(), "sent beside its card");

        // A person approves the kept call: it goes out once, and the call
        // that asked not to be kept reads that answer.
        lane.approve(&id, &github_oauth_rules()).await;
        let resp = lane.agent_unasked(unkept()).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], id.as_str());
        assert_eq!(received.lock().unwrap().len(), 1, "sent twice");
    }

    /// The line every run below says.
    const COMMAND_LINE: &str = "gh issue create --title a";

    /// One run of [`COMMAND_LINE`], as `onecli exec` says it.
    fn run_of_the_command(id: &str) -> common::exec_run::ExecRun {
        use base64::Engine as _;
        let line = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(COMMAND_LINE);
        common::exec_run::ExecRun::read(id, &line).expect("a run")
    }

    /// A call of a command is kept with the command on its card. Approving
    /// the command sends nothing. The command run again goes through, every
    /// call of it, and the run after that asks again.
    #[tokio::test]
    async fn an_approved_command_lets_one_run_of_it_through() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let (first, second, third) = (
            run_of_the_command("run-number-one-1"),
            run_of_the_command("run-number-two-2"),
            run_of_the_command("run-number-three"),
        );

        let id = pending_id(&lane.agent_running(&first, issue(r#"{"title":"a"}"#)).await);
        let card = lane.approvals.get_pending("org_1", "ws_1", &id).await;
        let command = card.expect("a card").command.expect("its command");
        assert_eq!(command.text, COMMAND_LINE);
        assert_eq!(command.run, first.id);

        lane.approve_command(&id).await;
        assert!(received.lock().unwrap().is_empty(), "approving sent a call");
        assert!(lane
            .approvals
            .list_pending("org_1", "ws_1")
            .await
            .is_empty());

        // The command run again: the call that asked, another change and a
        // read all go, and no card is made.
        for req in [
            issue(r#"{"title":"a"}"#),
            issue(r#"{"title":"b"}"#),
            issues(),
        ] {
            let resp = lane.agent_running(&second, req).await;
            assert_eq!(resp.status(), StatusCode::CREATED);
        }
        assert_eq!(received.lock().unwrap().len(), 3);
        assert!(lane
            .approvals
            .list_pending("org_1", "ws_1")
            .await
            .is_empty());

        // Run once more, it asks again: the approval was for one run.
        let again = lane.agent_running(&third, issue(r#"{"title":"a"}"#)).await;
        assert_ne!(pending_id(&again), id);
        // And the run that had it goes on.
        let resp = lane.agent_running(&second, issue(r#"{"title":"c"}"#)).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(received.lock().unwrap().len(), 4);
    }

    /// A command approved on a read may only read: its first change asks a
    /// person, with a card of its own.
    #[tokio::test]
    async fn a_command_approved_on_a_read_asks_again_for_a_change() {
        let (upstream, received) = recording_upstream(200, "[]").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let (first, second) = (
            run_of_the_command("run-number-one-1"),
            run_of_the_command("run-number-two-2"),
        );

        let id = pending_id(&lane.agent_running(&first, issues()).await);
        lane.approve_command(&id).await;

        let read = lane.agent_running(&second, issues()).await;
        assert_eq!(read.status(), StatusCode::OK);
        let change = lane.agent_running(&second, issue(r#"{"title":"a"}"#)).await;
        assert_ne!(pending_id(&change), id);
        assert_eq!(received.lock().unwrap().len(), 1, "a change went out");
    }

    /// A command may send calls side by side, and one of them can be kept
    /// just after a person approved the command on another. The command run
    /// again sends that one too, and its card is gone. The same call of
    /// another command has no pass: it waits as it did.
    #[tokio::test]
    async fn a_call_kept_just_after_its_command_was_approved_does_not_stop_the_next_run() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let store = &lane.approvals;
        let first = run_of_the_command("run-number-one-1");
        let id = pending_id(&lane.agent_running(&first, issue(r#"{"title":"a"}"#)).await);
        let beside = pending_id(&lane.agent_running(&first, issue(r#"{"title":"b"}"#)).await);
        let card = store.get_pending("org_1", "ws_1", &beside).await;
        let sealed = store.kept_call("org_1", "ws_1", &beside).await;
        lane.approve_command(&id).await;
        // The approval ended both. The second is stored once more, as a call
        // that had looked for the pass before there was one is.
        let late = PendingApproval {
            id: "late".to_string(),
            ..card.expect("a card")
        };
        store
            .keep(&late, &sealed.expect("its call"))
            .await
            .expect("kept");

        let other_line = {
            use base64::Engine as _;
            let line = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode("gh issue list");
            common::exec_run::ExecRun::read("run-of-another-1", &line).expect("a run")
        };
        let asked = lane
            .agent_running(&other_line, issue(r#"{"title":"b"}"#))
            .await;
        assert_eq!(pending_id(&asked), "late");
        assert!(received.lock().unwrap().is_empty());

        let second = run_of_the_command("run-number-two-2");
        for body in [r#"{"title":"a"}"#, r#"{"title":"b"}"#] {
            let resp = lane.agent_running(&second, issue(body)).await;
            assert_eq!(resp.status(), StatusCode::CREATED, "{body}");
        }
        assert_eq!(received.lock().unwrap().len(), 2);
        assert!(store.list_pending("org_1", "ws_1").await.is_empty());
    }

    /// A clone that waits on its connection, approved with its command, is
    /// approved for that run: the rest of it goes, and the next run of the
    /// command asks again. Approved by itself, it lets the rest of the clone
    /// go for a while, whichever run asks.
    #[tokio::test]
    async fn a_held_clone_approved_with_its_command_covers_that_run_only() {
        pin_test_header_timeout();
        for whole_command in [true, false] {
            let (upstream, received) = recording_upstream(200, "refs").await;
            let lane = Lane::to(upstream, TestMeter::default());
            let clone = || {
                Request::builder()
                    .uri("/acme/api.git/info/refs?service=git-upload-pack")
                    .header(kept::KEEP_HEADER, "false")
                    .body(http_body_util::Full::new(Bytes::new()))
                    .expect("request")
            };
            let run = run_of_the_command("run-number-one-1");
            let call = tokio::spawn({
                let (lane, run) = (Arc::clone(&lane), run.clone());
                async move { lane.agent_running(&run, clone()).await }
            });
            let id = held_approval_id(&lane.approvals).await;
            if whole_command {
                lane.approve_command(&id).await;
            } else {
                approve(&lane.approvals, &id).await;
            }
            let resp = tokio::time::timeout(Duration::from_secs(10), call)
                .await
                .expect("the approved call was answered")
                .expect("task");
            assert_eq!(resp.status(), StatusCode::OK);
            let rest = lane.agent_running(&run, clone()).await;
            assert_eq!(rest.status(), StatusCode::OK);
            assert_eq!(received.lock().unwrap().len(), 2);

            let again = run_of_the_command("run-number-two-2");
            let mut next = clone();
            next.headers_mut().remove(kept::KEEP_HEADER);
            let next = lane.agent_running(&again, next).await;
            if whole_command {
                assert_ne!(pending_id(&next), id);
                assert_eq!(received.lock().unwrap().len(), 2);
            } else {
                assert_eq!(next.status(), StatusCode::OK);
            }
        }
    }

    /// A call with no command is not let through by another call's
    /// command, and neither is the same command on a connection that says
    /// no run.
    #[tokio::test]
    async fn an_approved_command_covers_no_call_that_says_no_run() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let first = run_of_the_command("run-number-one-1");

        let id = pending_id(&lane.agent_running(&first, issue(r#"{"title":"a"}"#)).await);
        lane.approve_command(&id).await;

        let plain = lane.agent(issue(r#"{"title":"a"}"#)).await;
        let plain_id = pending_id(&plain);
        assert_ne!(plain_id, id);
        let card = lane.approvals.get_pending("org_1", "ws_1", &plain_id).await;
        assert_eq!(card.expect("a card").command, None);
        assert!(received.lock().unwrap().is_empty());
    }

    /// A call of a command that cannot be kept stops at once, as a kept
    /// call does, with a card that has no call behind it. Sent again while
    /// it waits, in any run, it is that card's call. Approving the command
    /// sends nothing, and the command run again sends the call.
    #[tokio::test]
    async fn a_call_of_a_command_that_cannot_be_kept_stops_at_once_for_its_command() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let (first, second) = (
            run_of_the_command("run-number-one-1"),
            run_of_the_command("run-number-two-2"),
        );

        let stopped = lane.agent_running(&first, issue(too_large_to_keep())).await;
        assert_eq!(stopped.status(), StatusCode::FORBIDDEN);
        let id = pending_id(&stopped);
        let told = answer_json(stopped).await;
        let message = told["message"].as_str().expect("a message");
        assert!(message.contains("could not keep this call"), "{message}");
        assert!(message.contains("\"Approve the command\""), "{message}");
        let card = lane.approvals.get_pending("org_1", "ws_1", &id).await;
        let card = card.expect("a card");
        assert!(kept::command_only(&card), "its call is stored");
        assert_eq!(card.expires_at - card.created_at, approval::kept::KEEP_SECS);
        // Nothing of the call is stored with it.
        let stored = lane.approvals.kept_call("org_1", "ws_1", &id).await;
        assert_eq!(stored.as_deref(), Some(""));

        // The same call, in this run and in the next: the card it has. A
        // body is not what tells it, since it was never read whole.
        for run in [&first, &second] {
            let again = lane.agent_running(run, issue(too_large_to_keep())).await;
            assert_eq!(pending_id(&again), id);
        }
        assert_eq!(lane.approvals.list_pending("org_1", "ws_1").await.len(), 1);
        assert!(received.lock().unwrap().is_empty(), "sent before approval");

        lane.approve_command(&id).await;
        assert!(received.lock().unwrap().is_empty(), "approving sent a call");
        assert!(lane
            .approvals
            .list_pending("org_1", "ws_1")
            .await
            .is_empty());

        let resp = lane
            .agent_running(&second, issue(too_large_to_keep()))
            .await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(received.lock().unwrap().len(), 1);
    }

    /// A call that cannot be kept and belongs to no command has nothing a
    /// person could approve but the call, so it still waits on its
    /// connection.
    #[tokio::test]
    async fn a_call_that_cannot_be_kept_waits_when_it_has_no_command() {
        pin_test_header_timeout();
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());

        let call = tokio::spawn({
            let lane = Arc::clone(&lane);
            async move { lane.agent(issue(too_large_to_keep())).await }
        });
        let id = held_approval_id(&lane.approvals).await;
        let card = lane.approvals.get_pending("org_1", "ws_1", &id).await;
        assert_eq!(card.expect("a card").kept, None);

        approve(&lane.approvals, &id).await;
        let resp = tokio::time::timeout(Duration::from_secs(10), call)
            .await
            .expect("the approved call was answered")
            .expect("task");
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(received.lock().unwrap().len(), 1);
    }

    /// A call of a command that asks to wait is held, whether or not it
    /// could be kept. Approving its command lets it go on that connection,
    /// and the rest of its run goes without waiting.
    #[tokio::test]
    async fn a_call_of_a_command_that_asks_to_wait_goes_on_when_its_command_is_approved() {
        pin_test_header_timeout();
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let run = run_of_the_command("run-number-one-1");
        let waiting = || {
            let mut req = issue(too_large_to_keep());
            req.headers_mut().insert(
                kept::KEEP_HEADER,
                hyper::header::HeaderValue::from_static("false"),
            );
            req
        };

        let call = tokio::spawn({
            let (lane, run) = (Arc::clone(&lane), run.clone());
            async move { lane.agent_running(&run, waiting()).await }
        });
        let id = held_approval_id(&lane.approvals).await;
        let card = lane.approvals.get_pending("org_1", "ws_1", &id).await;
        assert_eq!(card.expect("a card").kept, None);
        assert!(received.lock().unwrap().is_empty(), "sent before approval");

        lane.approve_command(&id).await;
        let resp = tokio::time::timeout(Duration::from_secs(10), call)
            .await
            .expect("the approved call was answered")
            .expect("task");
        assert_eq!(resp.status(), StatusCode::CREATED);

        let next = lane.agent_running(&run, waiting()).await;
        assert_eq!(next.status(), StatusCode::CREATED);
        assert_eq!(received.lock().unwrap().len(), 2);

        // The approval was for the run that waited: the command run again
        // asks a person.
        let again = run_of_the_command("run-number-two-2");
        let asked = lane.agent_running(&again, issue(r#"{"title":"a"}"#)).await;
        assert_ne!(pending_id(&asked), id);
        assert_eq!(received.lock().unwrap().len(), 2);
    }

    /// A request whose answer carries a secret belongs to no command: a
    /// person sees that one request, whatever command they approved. It
    /// waits on its connection, and the pass its run holds does not let it
    /// out.
    #[tokio::test]
    async fn a_request_whose_answer_carries_a_secret_goes_under_no_command() {
        pin_test_header_timeout();
        let (upstream, received) = recording_upstream(200, "[]").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let (first, second) = (
            run_of_the_command("run-number-one-1"),
            run_of_the_command("run-number-two-2"),
        );
        let alerts = || {
            Request::builder()
                .method("GET")
                .uri("/repos/acme/api/secret-scanning/alerts")
                .body(http_body_util::Full::new(Bytes::new()))
                .expect("request")
        };

        // The command is approved on an ordinary read, and its next run
        // takes that pass.
        let id = pending_id(&lane.agent_running(&first, issues()).await);
        lane.approve_command(&id).await;
        let read = lane.agent_running(&second, issues()).await;
        assert_eq!(read.status(), StatusCode::OK);

        let call = tokio::spawn({
            let (lane, run) = (Arc::clone(&lane), second.clone());
            async move { lane.agent_running(&run, alerts()).await }
        });
        let held = held_approval_id(&lane.approvals).await;
        let card = lane.approvals.get_pending("org_1", "ws_1", &held).await;
        let card = card.expect("a card");
        assert_eq!(card.command, None);
        assert_eq!(card.kept, None);
        assert_eq!(received.lock().unwrap().len(), 1, "a secret was read");
        call.abort();
    }

    /// A person denies a call that was not kept: its agent is told so
    /// once, on the same call sent again, and after that the call asks a
    /// person anew.
    #[tokio::test]
    async fn a_denied_call_that_was_not_kept_is_told_so_once() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let run = run_of_the_command("run-number-one-1");
        let send = || lane.agent_running(&run, issue(too_large_to_keep()));

        let id = pending_id(&send().await);
        let claimed = kept::claim_waiting(&*lane.approvals, "org_1", "ws_1", &id)
            .await
            .expect("the call waits");
        let denied = kept::refuse(
            &*lane.approvals,
            &claimed,
            approval::hold::Rejection::Declined,
            Some("user_1".to_string()),
        )
        .await;
        assert!(denied);

        let told = send().await;
        assert_eq!(told.status(), StatusCode::FORBIDDEN);
        let told = answer_json(told).await;
        assert_eq!(told["error"], "manual_approval_denied");
        assert_eq!(told["approval_id"], id.as_str());
        assert_ne!(pending_id(&send().await), id);
        assert!(
            received.lock().unwrap().is_empty(),
            "a denied call was sent"
        );
    }

    /// A call its organization has no room to keep, of a command, stops at
    /// once for its command too: its card takes far less room than it.
    #[tokio::test]
    async fn a_call_of_a_command_with_no_room_to_be_kept_stops_for_its_command() {
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        // Half a mebibyte is left: room for a card, not for this call.
        assert!(lane.approvals.take_room("org_1", 1 << 19).await);
        while lane.approvals.take_room("org_1", 1 << 20).await {}
        let run = run_of_the_command("run-number-one-1");
        let body = || vec![b'x'; (1 << 19) + 1];

        let stopped = lane.agent_running(&run, issue(body())).await;
        let id = pending_id(&stopped);
        let card = lane.approvals.get_pending("org_1", "ws_1", &id).await;
        let card = card.expect("a card");
        assert!(kept::command_only(&card));
        assert!(received.lock().unwrap().is_empty());

        // It was read whole, so it is told by what a kept call is told by.
        // Sent again it is that card's call wherever a kept call is looked
        // for: before the rules are asked, so even once they ask nothing,
        // and never as a second card once there is room for it.
        let again = lane.agent_running(&run, issue(body())).await;
        assert_eq!(pending_id(&again), id);
        let found_first = lane.agent_unasked(issue(body())).await;
        assert_eq!(pending_id(&found_first), id);
        assert_eq!(lane.approvals.list_pending("org_1", "ws_1").await.len(), 1);
        assert!(received.lock().unwrap().is_empty());
    }

    /// What `onecli exec` says in a request's own headers is for OneCLI
    /// only: it is on the card, it never reaches the service, and it does
    /// not make the call another call.
    #[tokio::test]
    async fn the_headers_of_a_run_are_read_and_never_sent() {
        use base64::Engine as _;
        let (upstream, received) = recording_upstream(201, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let said = |run: &str, title: &str| {
            let mut req = issue(format!(r#"{{"title":"{title}"}}"#));
            let line = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(COMMAND_LINE);
            for (name, value) in [
                (common::exec_run::RUN_HEADER, run),
                (common::exec_run::COMMAND_HEADER, line.as_str()),
            ] {
                req.headers_mut()
                    .insert(name, value.parse().expect("a header value"));
            }
            req
        };

        // The same call in another run is the call already kept.
        let id = pending_id(&lane.agent(said("run-number-one-1", "a")).await);
        assert_eq!(
            pending_id(&lane.agent(said("run-number-two-2", "a")).await),
            id
        );
        let card = lane.approvals.get_pending("org_1", "ws_1", &id).await;
        let card = card.expect("a card");
        assert_eq!(card.command.expect("its command").text, COMMAND_LINE);
        for name in common::exec_run::HEADERS {
            assert!(!card.headers.contains_key(name), "{name} is on the card");
        }

        // A call of the run that no rule asks about goes out without them.
        let resp = lane.agent_unasked(said("run-number-one-1", "b")).await;
        assert_eq!(resp.status(), StatusCode::CREATED);
        let received = received.lock().unwrap();
        for name in common::exec_run::HEADERS {
            assert!(!received[0].headers.contains_key(name), "{name} was sent");
        }
    }

    /// What became of an approved call is noted for whoever sent it: one
    /// that never reached its service may be sent again, one that went out
    /// and got no answer never is.
    #[tokio::test]
    async fn an_approved_call_notes_whether_it_reached_its_service() {
        pin_test_header_timeout();
        let (silent, accepts) = silent_upstream();
        for (upstream, status, sent) in [
            (
                closed_upstream(),
                StatusCode::BAD_GATEWAY,
                kept::Sent::NeverReached,
            ),
            (silent, StatusCode::GATEWAY_TIMEOUT, kept::Sent::NoAnswer),
        ] {
            let lane = Lane::to(upstream, TestMeter::default());
            let id = pending_id(&lane.agent(issue("{}")).await);
            let (call, approved) = lane.approved(&id).await;
            let resp = lane
                .send_approved(&call, &approved, &github_rules_held_for_approval())
                .await;
            assert_eq!(resp.status(), status);
            assert_eq!(approved.sent(), sent);
            assert!(!approved.logged(), "its row is its sender's to close");
        }
        assert_eq!(
            accepts.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "a call with no answer was sent again"
        );
    }

    /// A result written before its row is written again until the row is
    /// there, and no longer than the waits it is given.
    #[tokio::test(start_paused = true)]
    async fn a_result_with_no_row_yet_is_written_again_until_its_row_is_there() {
        let waits = [Duration::from_millis(250), Duration::from_secs(1)];
        let tries = std::sync::atomic::AtomicUsize::new(0);
        let on_try = |n: usize| {
            let tries = &tries;
            move || {
                let mine = tries.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                async move { anyhow::Ok(mine >= n) }
            }
        };
        let tried = || tries.swap(0, std::sync::atomic::Ordering::SeqCst);

        // Its row is there: one write, and no wait.
        let asked = tokio::time::Instant::now();
        assert!(written(&waits, on_try(1)).await.unwrap());
        assert_eq!((tried(), asked.elapsed()), (1, Duration::ZERO));

        // Its row comes after the first wait.
        let asked = tokio::time::Instant::now();
        assert!(written(&waits, on_try(2)).await.unwrap());
        assert_eq!((tried(), asked.elapsed()), (2, waits[0]));

        // No row ever: a try after each wait, and then it gives up.
        let asked = tokio::time::Instant::now();
        assert!(!written(&waits, on_try(usize::MAX)).await.unwrap());
        assert_eq!((tried(), asked.elapsed()), (3, waits[0] + waits[1]));

        // A write that fails is not tried again.
        let failed = written(&waits, || {
            tries.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { Err(anyhow::anyhow!("no database")) }
        })
        .await;
        assert!(failed.is_err());
        assert_eq!(tried(), 1);
    }

    /// A lookup that gets no answer in time sends nothing, and says nothing
    /// of where the call goes: the next lookup may answer. An approved call
    /// it stops is noted as never having reached its service, so the call
    /// waits again for a person. It is not ended as a call the gateway
    /// refuses.
    #[tokio::test(start_paused = true)]
    async fn an_approved_call_whose_lookup_gets_no_answer_never_reached_its_service() {
        let kept_on = Lane::to(closed_upstream(), TestMeter::default());
        let id = pending_id(&kept_on.agent(issue("{}")).await);
        let (call, approved) = kept_on.approved(&id).await;

        // Sent where the name's lookup never answers. Behind an environment
        // proxy the gateway looks the name up itself before it sends.
        let lane = Lane::at(
            crate::egress::NEVER_ANSWERS,
            closed_upstream(),
            TestMeter::default(),
        );
        let _proxy = BehindEnvProxy::enter();
        let resp = lane
            .send_approved(&call, &approved, &github_rules_held_for_approval())
            .await;
        assert_eq!(resp.status(), StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(
            resp.headers()[response::ERROR_HEADER],
            response::ERROR_DESTINATION_LOOKUP_TIMEOUT
        );
        assert_eq!(approved.sent(), kept::Sent::NeverReached);
    }

    /// A request held for a person's approval is not metered while it waits:
    /// the meter is asked only once it is approved, and told once the
    /// upstream answered. A request nobody approves costs nothing.
    #[tokio::test]
    async fn a_held_call_is_metered_only_after_it_is_approved() {
        pin_test_header_timeout();
        let (upstream, _) = recording_upstream(200, "{}").await;
        let lane = Lane::to(upstream, TestMeter::default());
        let call = tokio::spawn({
            let lane = Arc::clone(&lane);
            async move { lane.agent(issue(too_large_to_keep())).await }
        });

        let id = held_approval_id(&lane.approvals).await;
        assert_eq!(lane.meter.seen(), Vec::new(), "metered while it waited");

        approve(&lane.approvals, &id).await;
        let response = tokio::time::timeout(Duration::from_secs(10), call)
            .await
            .expect("the approved call was answered")
            .expect("task");
        assert_eq!(response.status(), StatusCode::OK);
        let seen = lane.meter.seen();
        assert_eq!(seen.len(), 2, "{seen:?}");
        assert!(matches!(seen[0], Metered::Admit { .. }), "{seen:?}");
        assert!(matches!(seen[1], Metered::Record(_)), "{seen:?}");
    }

    /// An approved call the meter then refuses is still not sent: the agent
    /// gets the meter's answer and nothing is recorded.
    #[tokio::test]
    async fn an_approved_call_the_meter_refuses_is_never_sent() {
        pin_test_header_timeout();
        let (upstream, accepts) = silent_upstream();
        let lane = Lane::to(
            upstream,
            TestMeter {
                refuse: true,
                ..TestMeter::default()
            },
        );
        let call = tokio::spawn({
            let lane = Arc::clone(&lane);
            async move { lane.agent(issue(too_large_to_keep())).await }
        });

        let id = held_approval_id(&lane.approvals).await;
        assert_eq!(lane.meter.seen(), Vec::new(), "metered while it waited");
        assert_eq!(
            accepts.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "the upstream was reached while the request waited"
        );

        approve(&lane.approvals, &id).await;
        let response = tokio::time::timeout(Duration::from_secs(10), call)
            .await
            .expect("the refusal came back without waiting for the upstream")
            .expect("task");
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(answer_json(response).await["error"], "meter_refused");
        assert_eq!(
            accepts.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "a refused call reached the upstream"
        );
        let seen = lane.meter.seen();
        assert_eq!(seen.len(), 1, "{seen:?}");
        assert!(matches!(seen[0], Metered::Admit { .. }), "{seen:?}");
    }

    /// A call the meter refuses is never sent: the agent gets the meter's
    /// answer, the upstream sees no connection, and nothing is recorded.
    #[tokio::test]
    async fn a_call_the_meter_refuses_is_never_sent_and_never_recorded() {
        pin_test_header_timeout();
        let (upstream, accepts) = silent_upstream();
        let meter = Arc::new(TestMeter {
            refuse: true,
            ..TestMeter::default()
        });
        let gateway = metered_gateway(upstream, github_oauth_rules, Arc::clone(&meter)).await;

        let response = tokio::time::timeout(
            Duration::from_secs(10),
            reqwest::Client::new()
                .post(format!("http://{gateway}/repos/acme/api/issues"))
                .body("{}")
                .send(),
        )
        .await
        .expect("the refusal came back without waiting for the upstream")
        .expect("gateway responded");

        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(response
            .text()
            .await
            .expect("body")
            .contains("meter_refused"));
        assert_eq!(
            accepts.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "a refused call reached the upstream"
        );
        assert_eq!(
            meter.seen(),
            vec![Metered::Admit {
                host: format!("api.github.com:{}", upstream.port()),
                plan: "free".to_string(),
            }],
            "asked once, told nothing"
        );
    }

    /// A call the upstream answers is recorded once, after it was admitted,
    /// whatever the status: the credential was used. The record names the
    /// organization, vault and agent of the session and an id the gateway
    /// made.
    #[tokio::test]
    async fn an_answered_call_is_admitted_then_recorded_once_with_any_status() {
        pin_test_header_timeout();
        for status in [200u16, 404, 500] {
            let upstream = github_upstream(status, "", "{}");
            let meter = Arc::new(TestMeter::default());
            let gateway = metered_gateway(upstream, github_oauth_rules, Arc::clone(&meter)).await;
            let response = reqwest::Client::new()
                .get(format!("http://{gateway}/repos/acme/api"))
                .send()
                .await
                .expect("gateway responded");
            assert_eq!(response.status().as_u16(), status);

            let seen = meter.seen();
            assert_eq!(seen.len(), 2, "status {status}: {seen:?}");
            assert!(matches!(seen[0], Metered::Admit { .. }), "{seen:?}");
            let Metered::Record(call) = &seen[1] else {
                panic!("status {status}: the second call was not a record: {seen:?}");
            };
            assert_eq!(call.organization_id, "org_1");
            assert_eq!(call.vault_id.as_deref(), Some("ws_1"));
            assert_eq!(call.session_id.as_deref(), Some(SESSION));
            assert_eq!(call.plan, "free");
            assert!(
                uuid::Uuid::parse_str(&call.request_id).is_ok(),
                "the request id is the gateway's own: {}",
                call.request_id
            );
        }
    }

    /// A request with no credential added is not metered: the meter is
    /// neither asked nor told.
    #[tokio::test]
    async fn a_call_with_nothing_injected_is_not_metered() {
        pin_test_header_timeout();
        let upstream = github_upstream(200, "", "{}");
        let meter = Arc::new(TestMeter {
            // Were it asked, the agent would see the refusal.
            refuse: true,
            ..TestMeter::default()
        });
        let gateway = metered_gateway(upstream, permissive_rules, Arc::clone(&meter)).await;
        let response = reqwest::Client::new()
            .get(format!("http://{gateway}/repos/acme/api"))
            .send()
            .await
            .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(meter.seen(), Vec::new());
    }

    /// A call that was admitted but that the upstream never answered is not
    /// recorded: neither one that got no response headers in time, nor one
    /// whose connection was refused.
    #[tokio::test]
    async fn a_call_the_upstream_never_answered_is_not_recorded() {
        pin_test_header_timeout();

        // No response headers before the deadline: the 504.
        let (silent, _accepts) = silent_upstream();
        let meter = Arc::new(TestMeter::default());
        let gateway = metered_gateway(silent, github_oauth_rules, Arc::clone(&meter)).await;
        let response = tokio::time::timeout(
            Duration::from_secs(10),
            reqwest::Client::new()
                .get(format!("http://{gateway}/repos/acme/api"))
                .send(),
        )
        .await
        .expect("bounded by the header deadline")
        .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        let seen = meter.seen();
        assert_eq!(seen.len(), 1, "{seen:?}");
        assert!(matches!(seen[0], Metered::Admit { .. }), "{seen:?}");

        // Nothing listens: the connection is refused.
        let closed = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
            listener.local_addr().expect("local addr")
        };
        let meter = Arc::new(TestMeter::default());
        let gateway = metered_gateway(closed, github_oauth_rules, Arc::clone(&meter)).await;
        let outcome = tokio::time::timeout(
            Duration::from_secs(10),
            reqwest::Client::new()
                .get(format!("http://{gateway}/repos/acme/api"))
                .send(),
        )
        .await
        .expect("a refused connection fails at once");
        // The handler returns an error, which the real server turns into a
        // 502. This harness has no such layer, so either a dropped
        // connection or an error status is the failed send.
        assert!(
            outcome.map_or(true, |resp| !resp.status().is_success()),
            "a send to a closed port succeeded"
        );
        let seen = meter.seen();
        assert_eq!(seen.len(), 1, "{seen:?}");
        assert!(matches!(seen[0], Metered::Admit { .. }), "{seen:?}");
    }

    /// One try a keyed upstream saw: the key it carried, and its body.
    type Try = (String, Vec<u8>);

    /// An upstream that answers by the `x-api-key` a request carries
    /// (`answer` gives its status line, extra header lines and body), and
    /// writes down each try.
    fn keyed_upstream(
        answer: fn(&str) -> (u16, &'static str, &'static str),
    ) -> (std::net::SocketAddr, Arc<std::sync::Mutex<Vec<Try>>>) {
        use std::io::{BufRead, BufReader, Read, Write};

        let tries = Arc::new(std::sync::Mutex::new(Vec::new()));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind keyed upstream");
        let addr = listener.local_addr().expect("local addr");
        let seen = Arc::clone(&tries);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
                let (mut key, mut length) = (String::new(), 0usize);
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    let (name, value) = line.split_once(':').unwrap_or(("", ""));
                    match name.to_ascii_lowercase().as_str() {
                        "x-api-key" => key = value.trim().to_string(),
                        "content-length" => length = value.trim().parse().unwrap_or(0),
                        _ => {}
                    }
                }
                let mut body = vec![0u8; length];
                let _ = reader.read_exact(&mut body);
                let (status, extra_headers, reply) = answer(&key);
                seen.lock().expect("tries").push((key, body));
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\n{extra_headers}content-length: {}\r\nconnection: close\r\n\r\n{reply}",
                    reply.len()
                );
                let _ = stream.flush();
            }
        });
        (addr, tries)
    }

    /// An Anthropic key of a chain, put on as `x-api-key: <id>`. Allowed over
    /// plain http: the test upstream is plain http.
    fn chained_key(id: &str, rank: u16) -> inject::InjectionRule {
        inject::InjectionRule {
            path_pattern: "*".to_string(),
            injections: vec![inject::Injection::SetHeader {
                name: "x-api-key".to_string(),
                value: id.to_string().into(),
            }],
            secret: None,
            llm: Some(inject::llm_choice::LlmKey {
                id: id.to_string(),
                name: id.to_string(),
                provider: "anthropic".to_string(),
                rank,
                subscription: true,
                unavailable: false,
                version: 0,
                deferred: false,
            }),
            service: Some(common::service_ref::ServiceRef::secret(id)),
            allow_plain_http: true,
        }
    }

    /// A request that names no key: `sub-a` goes on, `sub-b` may follow.
    fn chain_rules() -> ResolvedRules {
        ResolvedRules {
            injection_rules: vec![chained_key("sub-a", 0)],
            llm_fallbacks: vec![chained_key("sub-b", 1)],
            ..permissive_rules()
        }
    }

    /// Send one request with a body through the chain, and return what the
    /// agent got, the tries the upstream saw, and what the meter saw.
    async fn through_the_chain(
        answer: fn(&str) -> (u16, &'static str, &'static str),
    ) -> (u16, String, Vec<Try>, Vec<Metered>) {
        through_a_changed_chain(chain_rules, chain_rules, answer).await
    }

    /// [`through_the_chain`] for a request that goes with `rules`, in a
    /// session that reads as `now` when it is read again.
    async fn through_a_changed_chain(
        rules: fn() -> ResolvedRules,
        now: fn() -> ResolvedRules,
        answer: fn(&str) -> (u16, &'static str, &'static str),
    ) -> (u16, String, Vec<Try>, Vec<Metered>) {
        pin_test_header_timeout();
        let (upstream, tries) = keyed_upstream(answer);
        let meter = Arc::new(TestMeter::default());
        let gateway = changed_gateway(
            upstream,
            rules,
            now,
            Arc::clone(&meter),
            approval::in_memory(),
        )
        .await;
        let response = reqwest::Client::new()
            .post(format!("http://{gateway}/v1/messages"))
            .body("the conversation")
            .send()
            .await
            .expect("gateway responded");
        let status = response.status().as_u16();
        let body = response.text().await.expect("body");
        let tries = tries.lock().expect("tries").clone();
        (status, body, tries, meter.seen())
    }

    fn tried(keys: &[&str]) -> Vec<Try> {
        keys.iter()
            .map(|key| (key.to_string(), b"the conversation".to_vec()))
            .collect()
    }

    /// A used-up window moves the request to the next key, body and all,
    /// before the agent sees anything. One call is metered.
    #[tokio::test]
    async fn a_refused_key_moves_the_request_to_the_next() {
        let (status, body, tries, seen) = through_the_chain(|key| match key {
            "sub-a" => (
                429,
                "anthropic-ratelimit-unified-status: rejected\r\n",
                r#"{"type":"error"}"#,
            ),
            _ => (200, "", r#"{"served":"b"}"#),
        })
        .await;
        assert_eq!((status, body.as_str()), (200, r#"{"served":"b"}"#));
        assert_eq!(tries, tried(&["sub-a", "sub-b"]));
        let records = seen
            .iter()
            .filter(|m| matches!(m, Metered::Record(_)))
            .count();
        assert_eq!(records, 1, "{seen:?}");
    }

    /// What another key would not change goes to the agent as it is.
    #[tokio::test]
    async fn an_overloaded_provider_is_not_moved_from() {
        let (status, _, tries, _) =
            through_the_chain(|_| (529, "", r#"{"type":"overloaded_error"}"#)).await;
        assert_eq!(status, 529);
        assert_eq!(tries, tried(&["sub-a"]));
    }

    /// Every key refused: the agent gets the last answer, whole.
    #[tokio::test]
    async fn the_last_refusal_reaches_the_agent() {
        let (status, body, tries, _) = through_the_chain(|key| match key {
            "sub-a" => (401, "", r#"{"refused":"a"}"#),
            _ => (
                403,
                "",
                r#"{"type":"error","error":{"type":"permission_error"}}"#,
            ),
        })
        .await;
        assert_eq!(
            (status, body.as_str()),
            (
                403,
                r#"{"type":"error","error":{"type":"permission_error"}}"#
            )
        );
        assert_eq!(tries, tried(&["sub-a", "sub-b"]));
    }

    /// `sub-a`'s plan is used up, and `sub-b` serves.
    fn sub_a_used_up(key: &str) -> (u16, &'static str, &'static str) {
        match key {
            "sub-a" => (
                429,
                "anthropic-ratelimit-unified-status: rejected\r\n",
                r#"{"type":"error"}"#,
            ),
            _ => (200, "", r#"{"served":"b"}"#),
        }
    }

    /// A custom key the request carries beside its LLM key, put on as
    /// `x-custom`.
    fn custom_key(id: &str) -> inject::InjectionRule {
        inject::InjectionRule {
            path_pattern: "*".to_string(),
            injections: vec![inject::Injection::SetHeader {
                name: "x-custom".to_string(),
                value: id.to_string().into(),
            }],
            secret: None,
            llm: None,
            service: Some(common::service_ref::ServiceRef::secret(id)),
            allow_plain_http: true,
        }
    }

    /// [`chain_rules`] with the custom key `c1` on the request too.
    fn chain_rules_with_a_custom_key() -> ResolvedRules {
        let mut rules = chain_rules();
        rules.injection_rules.push(custom_key("c1"));
        rules
    }

    /// A custom rule of the vault on every call to the test host.
    fn host_rule(name: &str, action: &str, require_approval: bool) -> db::PolicyRuleV2Row {
        rule_on("api.github.com", name, action, require_approval)
    }

    /// A custom rule of the vault on every call to `host`.
    fn rule_on(
        host: &str,
        name: &str,
        action: &str,
        require_approval: bool,
    ) -> db::PolicyRuleV2Row {
        db::PolicyRuleV2Row {
            id: name.to_string(),
            logical_id: name.to_string(),
            name: name.to_string(),
            source: "custom".to_string(),
            priority: 1,
            is_default: false,
            action: action.to_string(),
            rate_limit: None,
            rate_limit_window: None,
            require_approval,
            conditions: None,
            identities: sqlx::types::Json(Vec::new()),
            targets: sqlx::types::Json(vec![db::PolicyTargetRow {
                kind: "network".to_string(),
                app_provider: None,
                app_tools: Vec::new(),
                app_connection_scope: None,
                app_connection_id: None,
                secret_id: None,
                secret_scope: None,
                host_pattern: Some(host.to_string()),
                path_pattern: None,
                method: None,
            }]),
        }
    }

    /// [`chain_rules`] under a block saved while the first key answered.
    fn chain_rules_blocked() -> ResolvedRules {
        let mut rules = chain_rules();
        rules.policy_rules_v2.workspace = vec![host_rule("blocked", "block", false)];
        rules
    }

    /// [`chain_rules`] under a rule that asks a person.
    fn chain_rules_asking() -> ResolvedRules {
        let mut rules = chain_rules();
        rules.policy_rules_v2.workspace = vec![host_rule("ask first", "allow", true)];
        rules
    }

    /// A custom key taken out of the session while the first key answered
    /// is not sent again with the next: the request does not move, and the
    /// agent gets the first key's refusal.
    #[tokio::test]
    async fn a_key_taken_out_while_the_first_key_answers_stops_the_move() {
        let (status, _, tries, _) =
            through_a_changed_chain(chain_rules_with_a_custom_key, chain_rules, sub_a_used_up)
                .await;
        assert_eq!(status, 429);
        assert_eq!(tries, tried(&["sub-a"]));
    }

    /// A custom key the session still holds goes on with the next key.
    #[tokio::test]
    async fn a_key_still_held_moves_with_the_request() {
        let (status, _, tries, _) = through_a_changed_chain(
            chain_rules_with_a_custom_key,
            chain_rules_with_a_custom_key,
            sub_a_used_up,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(tries, tried(&["sub-a", "sub-b"]));
    }

    /// A block saved while the first key answered stops the move, though it
    /// names no key.
    #[tokio::test]
    async fn a_block_saved_while_the_first_key_answers_stops_the_move() {
        let (status, _, tries, _) =
            through_a_changed_chain(chain_rules, chain_rules_blocked, sub_a_used_up).await;
        assert_eq!(status, 429);
        assert_eq!(tries, tried(&["sub-a"]));
    }

    /// [`chain_rules`] under a block of the calls whose body says
    /// "conversation": a rule the first send had none like, so it buffered
    /// no body to read.
    fn chain_rules_blocked_by_body() -> ResolvedRules {
        let mut rules = chain_rules();
        let mut block = host_rule("no conversations", "block", false);
        block.conditions = Some(serde_json::json!([
            {"target": "body", "operator": "contains", "value": "conversation"}
        ]));
        rules.policy_rules_v2.workspace = vec![block];
        rules
    }

    /// A block that reads the body, saved while the first key answered,
    /// stops the move: the retry is checked on the whole body it keeps.
    #[tokio::test]
    async fn a_body_block_saved_while_the_first_key_answers_stops_the_move() {
        let (status, _, tries, _) =
            through_a_changed_chain(chain_rules, chain_rules_blocked_by_body, sub_a_used_up).await;
        assert_eq!(status, 429);
        assert_eq!(tries, tried(&["sub-a"]));
    }

    /// A rule that asks a person, saved while the first key answered, stops
    /// the move: the agent's next try is held for that person.
    #[tokio::test]
    async fn a_question_saved_while_the_first_key_answers_stops_the_move() {
        let (status, _, tries, _) =
            through_a_changed_chain(chain_rules, chain_rules_asking, sub_a_used_up).await;
        assert_eq!(status, 429);
        assert_eq!(tries, tried(&["sub-a"]));
    }

    /// A call a person approved moves to the next key under the rule it was
    /// approved under: the person answered for the call, not for its key.
    #[tokio::test]
    async fn an_approved_call_moves_under_the_rule_it_was_approved_under() {
        pin_test_header_timeout();
        let (upstream, tries) = keyed_upstream(sub_a_used_up);
        let approvals = approval::in_memory();
        let gateway = changed_gateway(
            upstream,
            chain_rules_asking,
            chain_rules_asking,
            Arc::new(TestMeter::default()),
            Arc::clone(&approvals),
        )
        .await;
        let call = tokio::spawn(
            reqwest::Client::new()
                .post(format!("http://{gateway}/v1/messages"))
                .body("the conversation")
                .send(),
        );
        let id = held_approval_id(&approvals).await;
        approve(&approvals, &id).await;
        let response = tokio::time::timeout(Duration::from_secs(10), call)
            .await
            .expect("the approved call was answered")
            .expect("client task")
            .expect("gateway responded");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(*tries.lock().expect("tries"), tried(&["sub-a", "sub-b"]));
    }
}

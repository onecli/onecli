//! Request injection and agent authentication.
//!
//! This crate handles:
//! - Extracting session tokens from `Proxy-Authorization` headers
//! - Applying injection rules (set_header, remove_header, set_param, set_path,
//!   replace_path_regex) to forwarded requests
//! - Path pattern matching for injection rules

pub mod default_interceptions;
pub mod llm_choice;
pub mod secret_choice;
pub mod secret_inject;
pub mod settled_path;

use std::borrow::Cow;
use std::sync::{Arc, OnceLock};

use base64::Engine;
use common::exec_run::ExecRun;
use dashmap::DashMap;
use hyper::header::{HeaderName, HeaderValue};
use hyper::Request;
use regex::Regex;
use tracing::warn;

pub use secret::Secret;

// ── Data types ──────────────────────────────────────────────────────────

/// A single injection instruction.
///
/// Each value is a [`Secret`]: printed redacted, never serialized, wiped on
/// drop. So an `Injection` (and an [`InjectionRule`]) cannot be written to a
/// cache or a log by accident: the compiler refuses.
#[derive(Debug, Clone, PartialEq)]
#[allow(clippy::enum_variant_names)]
pub enum Injection {
    SetHeader {
        name: String,
        value: Secret,
    },
    /// Remove the client's header `name`, which the rule's credential stands
    /// in for (an Anthropic key sent in the header the agent did not use).
    /// Applied after its rule's credential, and only when it went on, as
    /// [`Injection::AddHeaderItem`] is: a credential that cannot be written
    /// leaves the request as the agent sent it.
    RemoveHeader {
        name: String,
    },
    /// Add `item` to the comma-separated list in header `name`, keeping the
    /// items the client listed, for a credential that is only read with a
    /// flag beside it: an Anthropic OAuth token needs
    /// `anthropic-beta: oauth-2025-04-20`. Applied after its rule's
    /// credential, and only when it went on, so it travels with the
    /// credential and never without it. Not counted as an injection of its
    /// own.
    AddHeaderItem {
        name: String,
        item: String,
    },
    /// Add or replace a URL query parameter.
    SetParam {
        name: String,
        value: Secret,
    },
    /// Substitute the secret into a `{value}` hole in the URL path (template mode).
    /// The agent emits the natural URL shape with any/empty filler in the secret's
    /// slot; the gateway replaces that slot with `value`. Used for token-in-path
    /// APIs like Telegram (`/bot<token>/sendMessage`).
    SetPath {
        /// Path template containing exactly one `{value}` hole, e.g. `/bot{value}`.
        template: String,
        /// The resolved secret value substituted into the hole.
        value: Secret,
    },
    /// Rewrite the URL path via a regex (advanced mode). `replacement` may use
    /// `$N` capture references and a literal `{value}` token for the secret.
    ReplacePathRegex {
        /// The regex matched against the request path (query stripped).
        pattern: String,
        /// Replacement template; `$N` are expanded from captures, then `{value}`
        /// is replaced with the secret (so a `$` in the secret is never reinterpreted).
        replacement: String,
        /// The resolved secret value.
        value: Secret,
    },
}

/// A rule matching a path pattern with injection instructions.
#[derive(Debug, Clone, PartialEq)]
pub struct InjectionRule {
    pub path_pattern: String,
    pub injections: Vec<Injection>,
    /// The custom (generic) secret this rule came from, if any. Drives
    /// per-request disambiguation (`secret_choice`).
    pub secret: Option<secret_choice::SecretRef>,
    /// The LLM key this rule came from, if any. Drives the per-request
    /// choice among one provider's keys (`llm_choice`).
    pub llm: Option<llm_choice::LlmKey>,
    /// The service whose value this rule carries (any secret, or an app
    /// connection), for the request log. Ids only: the event copies this
    /// ref out and never holds the rule.
    pub service: Option<common::service_ref::ServiceRef>,
    /// The service's person allowed it over plain `http://`. False for
    /// vault rules and for anything with no such setting: the gateway then
    /// refuses to send this rule over clear text.
    pub allow_plain_http: bool,
}

/// Whether a plain `http://` request may go out with these rules and
/// mints: yes only when it carries no credential at all, or when
/// every credential it would carry was allowed over clear text. A skipped
/// credential refuses too, so the answer does not change when it comes back.
pub fn cleartext_allowed<'a>(
    rules: &[InjectionRule],
    pending_allowed: impl IntoIterator<Item = &'a bool>,
    credential_skipped: bool,
) -> bool {
    !credential_skipped
        && rules.iter().all(|r| r.allow_plain_http)
        && pending_allowed.into_iter().all(|allowed| *allowed)
}

// ── Session token extraction ──────────────────────────────────────────────

/// The proxy username that selects the open lane (`open:<session token>`).
///
/// A declaration, not a detection: the gateway cannot tell a browser from
/// `curl` at CONNECT time, and does not try. Anything inside the sandbox can
/// send this username, and gains nothing by doing so, because the open lane
/// never injects a credential. It only changes what the gateway does with
/// bytes it would otherwise decrypt: relay them. Not "browser": other clients
/// that need an untouched TLS session (a client-certificate dance, a pinned
/// certificate, an SSH-over-443) belong on the same lane.
pub const OPEN_LANE_USER: &str = "open";

/// The proxy username prefix that names one service for a whole proxy connection
/// (`service-<id>:<session token>`). It makes the choice the
/// `x-onecli-service-id` header makes on one request, for a client that
/// can set a proxy but not a header: any tool that only reads `HTTPS_PROXY`.
///
/// A preference, not an order: the proxy applies it only on a host where it
/// names one of the session's own services, and a request's header outranks it.
/// Like the header, it can only ever choose among services the session may
/// already use, so sending it gains nothing the header would not.
pub const SERVICE_USER_PREFIX: &str = "service-";

/// The longest id a `service-<id>` username carries.
const MAX_SERVICE_USER_ID_LEN: usize = 128;

/// The proxy username prefixes of the two words `onecli exec` says of the
/// command a connection's calls belong to: which run of it
/// (`run-<id>`), and its line (`cmd-<base64url of the line>`). They say what
/// the `x-onecli-run` and `x-onecli-command` headers say on one request, for
/// a client that can set a proxy but not a header. Read by
/// [`ExecRun::read`], and only together: half of a run is no run.
///
/// They change nothing about whether a call may go. A card made for such a
/// call shows the line, and a person can approve the whole command.
pub const RUN_USER_PREFIX: &str = "run-";
pub const COMMAND_USER_PREFIX: &str = "cmd-";

/// What joins the words of a proxy username that says more than one thing
/// (`service-<id>.run-<id>.cmd-<line>`). No word holds it, so a name splits
/// one way only.
const USER_WORD_SEPARATOR: char = '.';

/// What a proxy username asks for, for every request of its connection.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct UserAsks<'a> {
    service_id: Option<&'a str>,
    exec_run: Option<ExecRun>,
}

impl<'a> UserAsks<'a> {
    /// What `user` asks for: each of its words is one thing, said once. A
    /// name with a word that is none of them, or with half of a run, asks
    /// for nothing at all, as a mistyped id always did: a name is read
    /// whole or not read.
    fn of(user: &'a str) -> Self {
        let (mut service_id, mut run, mut command) = (None, None, None);
        for word in user.split(USER_WORD_SEPARATOR) {
            let said_once = if let Some(id) = service_id_of(word) {
                service_id.replace(id).is_none()
            } else if let Some(id) = word.strip_prefix(RUN_USER_PREFIX) {
                run.replace(id).is_none()
            } else if let Some(line) = word.strip_prefix(COMMAND_USER_PREFIX) {
                command.replace(line).is_none()
            } else {
                false
            };
            if !said_once {
                return Self::default();
            }
        }
        let exec_run = match (run, command) {
            (None, None) => None,
            (Some(run), Some(command)) => match ExecRun::read(run, command) {
                Some(exec_run) => Some(exec_run),
                None => return Self::default(),
            },
            _ => return Self::default(),
        };
        Self {
            service_id,
            exec_run,
        }
    }
}

/// The id a `service-<id>` word carries: 1 to 128 ASCII letters, digits,
/// `_` or `-`. `None` for any other word.
fn service_id_of(word: &str) -> Option<&str> {
    let id = word.strip_prefix(SERVICE_USER_PREFIX)?;
    let well_formed = !id.is_empty()
        && id.len() <= MAX_SERVICE_USER_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    well_formed.then_some(id)
}

/// Which path a CONNECT takes once its token is accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyLane {
    /// Terminate TLS, inject credentials, enforce per-request policy, log
    /// every request. The default: every username but [`OPEN_LANE_USER`].
    Mitm,
    /// Relay the client's bytes to the host untouched: no injection, no
    /// per-request policy, one activity row per tunnel. Host block rules and
    /// the destination guard still apply at CONNECT.
    Open,
}

impl ProxyLane {
    /// The lane a proxy username selects. Exact match only (`open`, not
    /// `Open` or `open-browser`): a lane is a protocol switch, and a loose
    /// match would let a typo silently change what happens to the bytes.
    #[must_use]
    pub fn from_user(user: Option<&str>) -> Self {
        match user {
            Some(OPEN_LANE_USER) => Self::Open,
            _ => Self::Mitm,
        }
    }
}

/// The `Proxy-Authorization: Basic` pair an agent presents.
///
/// `Debug` redacts the token: this value sits one `?` away from a log line,
/// and a proxy token in the logs is a credential leak.
#[derive(Clone, PartialEq, Eq)]
pub struct ProxyCredential {
    /// The username, when the pair had one. Carries no identity (the token
    /// does): it selects the [`ProxyLane`], and for the connection a
    /// service ([`Self::service_id`]) and the run of a command its calls
    /// belong to ([`Self::exec_run`]).
    pub user: Option<String>,
    /// The session token. May be empty; callers reject that.
    pub token: String,
}

impl std::fmt::Debug for ProxyCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The username can carry a command's line, which is never logged.
        f.debug_struct("ProxyCredential")
            .field("lane", &self.lane())
            .field("token", &"<redacted>")
            .finish()
    }
}

impl ProxyCredential {
    #[must_use]
    pub fn lane(&self) -> ProxyLane {
        ProxyLane::from_user(self.user.as_deref())
    }

    /// What the username asks for. One with none asks for nothing.
    fn user_asks(&self) -> UserAsks<'_> {
        self.user.as_deref().map(UserAsks::of).unwrap_or_default()
    }

    /// The service the username names for every request of its connection
    /// ([`SERVICE_USER_PREFIX`]). A username that is not well formed names
    /// none.
    #[must_use]
    pub fn service_id(&self) -> Option<&str> {
        self.user_asks().service_id
    }

    /// The run of a command the username says every request of its
    /// connection belongs to ([`RUN_USER_PREFIX`], [`COMMAND_USER_PREFIX`]).
    #[must_use]
    pub fn exec_run(&self) -> Option<ExecRun> {
        self.user_asks().exec_run
    }
}

/// Extract the session token from `Proxy-Authorization: Basic base64({user}:{token})`.
/// Returns `None` if the header is missing or malformed.
///
/// The scheme's name is read in any case, as HTTP defines it (RFC 9110,
/// 11.1): some clients write `basic`, among them PySocks, which Python's
/// Google API client tunnels through.
#[must_use]
pub fn extract_proxy_credential<T>(req: &Request<T>) -> Option<ProxyCredential> {
    let value = req.headers().get("proxy-authorization")?.to_str().ok()?;
    let (scheme, encoded) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("Basic") {
        return None;
    }
    let encoded = encoded.trim();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .ok()?;
    let decoded_str = String::from_utf8(decoded).ok()?;
    // Format is "{username}:{token}": the token rides in the password field.
    // Follows the convention of GitHub/GitLab/Bitbucket: dummy username, token as password.
    // Also handles legacy "{token}:" format (token as username, empty password).
    Some(match decoded_str.split_once(':') {
        Some((user, pass)) if !pass.is_empty() => ProxyCredential {
            user: Some(user.to_string()),
            token: pass.to_string(),
        },
        // Empty password → the token is the username, and there is no username.
        Some((user, _)) => ProxyCredential {
            user: None,
            token: user.to_string(),
        },
        None => ProxyCredential {
            user: None,
            token: decoded_str,
        },
    })
}

// ── Injection application ───────────────────────────────────────────────

/// Apply injection rules to the request headers and URL path.
/// `request_path` may be mutated when `SetParam` injections add query parameters.
/// Returns the number of injection actions applied.
pub fn apply_injections(
    headers: &mut hyper::HeaderMap,
    request_path: &mut String,
    rules: &[InjectionRule],
) -> usize {
    apply_injections_tracked(headers, request_path, rules).0
}

/// [`apply_injections`], plus the services of the rules that applied at least
/// one action: deduplicated, in rule order. What the request log records.
pub fn apply_injections_tracked(
    headers: &mut hyper::HeaderMap,
    request_path: &mut String,
    rules: &[InjectionRule],
) -> (usize, Vec<common::service_ref::ServiceRef>) {
    let mut count = 0;
    let mut services = Vec::new();

    for rule in rules {
        if !path_matches(request_path, &rule.path_pattern) {
            continue;
        }
        // The rule's credential first. What only goes with it (the agent's
        // header it stands in for, a flag it needs) follows once it is on,
        // so a credential that cannot be written leaves the request as the
        // agent sent it, and counts as nothing.
        let mut applied = 0;
        for injection in &rule.injections {
            match injection {
                Injection::SetHeader { name, value } => {
                    if let (Ok(header_name), Ok(header_value)) = (
                        HeaderName::from_bytes(name.as_bytes()),
                        HeaderValue::from_str(value.expose()),
                    ) {
                        headers.insert(header_name, header_value);
                        applied += 1;
                    } else {
                        warn!(
                            header = %name,
                            "injection skipped: invalid header name or value"
                        );
                    }
                }
                Injection::SetParam { name, value } => {
                    apply_set_param(request_path, name, value.expose());
                    applied += 1;
                }
                Injection::SetPath { template, value } => {
                    if apply_set_path(request_path, template, value.expose()) {
                        applied += 1;
                    }
                }
                Injection::ReplacePathRegex {
                    pattern,
                    replacement,
                    value,
                } => {
                    if apply_replace_path_regex(request_path, pattern, replacement, value.expose())
                    {
                        applied += 1;
                    }
                }
                Injection::RemoveHeader { .. } | Injection::AddHeaderItem { .. } => {}
            }
        }
        if applied == 0 {
            continue;
        }
        for injection in &rule.injections {
            match injection {
                Injection::RemoveHeader { name } => {
                    if let Ok(header_name) = HeaderName::from_bytes(name.as_bytes()) {
                        if headers.remove(&header_name).is_some() {
                            applied += 1;
                        }
                    }
                }
                Injection::AddHeaderItem { name, item } => add_header_item(headers, name, item),
                _ => {}
            }
        }
        count += applied;
        if let Some(service) = &rule.service {
            common::service_ref::push_unique(&mut services, service);
        }
    }

    (count, services)
}

/// Add `item` to the comma-separated list in header `name` unless it is
/// listed already. The list stays on one line, since a server may read only
/// the first, and keeps every item the client sent, in its order.
fn add_header_item(headers: &mut hyper::HeaderMap, name: &str, item: &str) {
    let Ok(header_name) = HeaderName::from_bytes(name.as_bytes()) else {
        warn!(header = %name, "header item skipped: invalid header name");
        return;
    };
    let list = {
        let mut items: Vec<&str> = Vec::new();
        for value in headers.get_all(&header_name) {
            let Ok(text) = value.to_str() else {
                warn!(header = %name, "header item skipped: the client's value is not text");
                return;
            };
            items.extend(
                text.split(',')
                    .map(str::trim)
                    .filter(|listed| !listed.is_empty()),
            );
        }
        if items.iter().any(|listed| listed.eq_ignore_ascii_case(item)) {
            return;
        }
        items.push(item);
        items.join(",")
    };
    match HeaderValue::from_str(&list) {
        Ok(list) => {
            headers.insert(header_name, list);
        }
        Err(_) => warn!(header = %name, "header item skipped: invalid header value"),
    }
}

/// The rules whose path pattern covers `request_path`, in order: the filter
/// [`apply_injections_tracked`] runs on the request's path before injecting.
pub fn rules_on_path<'a>(
    rules: &'a [InjectionRule],
    request_path: &'a str,
) -> impl Iterator<Item = &'a InjectionRule> + 'a {
    rules
        .iter()
        .filter(move |rule| path_matches(request_path, &rule.path_pattern))
}

/// The secrets a request on `request_path` carries: the secret services of
/// [`rules_on_path`], deduplicated in rule order. `rules` must be the
/// request's final set (after secret disambiguation), the same one
/// [`apply_injections_tracked`] is given.
pub fn secrets_on_path<'a>(
    rules: &'a [InjectionRule],
    request_path: &'a str,
) -> Vec<&'a common::service_ref::ServiceRef> {
    let mut secrets = Vec::new();
    for rule in rules_on_path(rules, request_path) {
        if let Some(service) = &rule.service {
            if service.kind == common::service_ref::ServiceKind::Secret
                && !secrets.contains(&service)
            {
                secrets.push(service);
            }
        }
    }
    secrets
}

/// The ids of [`secrets_on_path`]. The policy decides a service permission
/// only for a secret in this set.
pub fn secret_ids_on_path(rules: &[InjectionRule], request_path: &str) -> Vec<String> {
    secrets_on_path(rules, request_path)
        .into_iter()
        .map(|secret| secret.id.clone())
        .collect()
}

/// The names of the headers [`apply_injections`] sets on `request_path`:
/// every `SetHeader` of a matching rule whose value is a valid header value
/// (one that is not is skipped there, and would leave the agent's own header
/// in place). What a request carries in these after injection is the
/// credential, and only that.
pub fn injected_header_names(rules: &[InjectionRule], request_path: &str) -> Vec<HeaderName> {
    let mut names: Vec<HeaderName> = Vec::new();
    for rule in rules {
        if !path_matches(request_path, &rule.path_pattern) {
            continue;
        }
        for injection in &rule.injections {
            let Injection::SetHeader { name, value } = injection else {
                continue;
            };
            let (Ok(name), Ok(_)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(value.expose()),
            ) else {
                continue;
            };
            if !names.contains(&name) {
                names.push(name);
            }
        }
    }
    names
}

/// True for the two host-wide catch-all shapes (`*` and `/*`) that
/// [`path_matches`] accepts for every request path.
pub fn is_catch_all_pattern(pattern: &str) -> bool {
    matches!(pattern, "*" | "/*")
}

/// True when any rule's `path_pattern` matches the request path. A missing
/// request path is conservatively non-matching.
pub fn rules_serve_path(rules: &[InjectionRule], request_path: Option<&str>) -> bool {
    request_path.is_some_and(|path| {
        rules
            .iter()
            .any(|rule| path_matches(path, &rule.path_pattern))
    })
}

/// Merge app-connection and secret injection rules for one request.
///
/// Both sets are path-scoped, so they coexist on shared hosts — e.g.
/// `www.googleapis.com`, where a `/youtube/*` API-key secret and a
/// `/calendar/*` OAuth Bearer serve different APIs (#428).
/// [`apply_injections`] applies every matching rule in order with
/// last-insert-wins per header, so ordering encodes precedence:
///
/// - specific patterns out-rank catch-alls (`*` / `/*`) regardless of
///   source, so a host-wide secret doesn't starve path-scoped apps;
/// - on equal specificity, secrets keep their historical precedence over
///   apps, so pre-existing overlapping configs keep injecting the secret;
/// - disjoint patterns simply coexist. A path matched by rules of both
///   sources with different injection kinds (e.g. a query-param key and a
///   Bearer header) carries both — pre-existing apply semantics.
pub fn merge_injection_rules(
    app_rules: Vec<InjectionRule>,
    secret_rules: Vec<InjectionRule>,
) -> Vec<InjectionRule> {
    // Single-source resolutions pass through untouched: the specificity law
    // arbitrates real coexistence, never a lone source, whose list order is
    // load-bearing pre-existing behavior.
    if app_rules.is_empty() {
        return secret_rules;
    }
    if secret_rules.is_empty() {
        return app_rules;
    }
    let (app_catch_all, app_specific): (Vec<_>, Vec<_>) = app_rules
        .into_iter()
        .partition(|rule| is_catch_all_pattern(&rule.path_pattern));
    let (secret_catch_all, secret_specific): (Vec<_>, Vec<_>) = secret_rules
        .into_iter()
        .partition(|rule| is_catch_all_pattern(&rule.path_pattern));

    let mut merged = app_catch_all;
    merged.extend(secret_catch_all);
    merged.extend(app_specific);
    merged.extend(secret_specific);
    merged
}

/// Add or replace a URL query parameter in a path+query string.
///
/// Only the injected parameter is encoded via `form_urlencoded`; existing
/// query segments are preserved byte-for-byte so their on-the-wire encoding
/// is never altered (important for signature-based auth like AWS SigV4).
///
/// Fragments (`#…`) are preserved and kept after the query string.
fn apply_set_param(request_path: &mut String, name: &str, value: &str) {
    let encoded_pair = form_urlencoded::Serializer::new(String::new())
        .append_pair(name, value)
        .finish();
    let encoded_name = &encoded_pair[..encoded_pair
        .find('=')
        .expect("BUG: form_urlencoded always produces name=value")];

    // Strip fragment — query params must appear before it.
    let fragment = request_path.find('#').map(|pos| {
        let frag = request_path[pos..].to_string();
        request_path.truncate(pos);
        frag
    });

    match request_path.find('?') {
        None => {
            request_path.push('?');
            request_path.push_str(&encoded_pair);
        }
        Some(qmark) => {
            let query_start = qmark + 1;
            let query = request_path[query_start..].to_string();

            if query.is_empty() {
                request_path.push_str(&encoded_pair);
            } else {
                let mut result =
                    String::with_capacity(query_start + query.len() + 1 + encoded_pair.len());
                result.push_str(&request_path[..query_start]);

                let mut replaced = false;
                for (i, segment) in query.split('&').enumerate() {
                    if i > 0 {
                        result.push('&');
                    }
                    let seg_name = segment.split_once('=').map_or(segment, |(n, _)| n);
                    if seg_name == encoded_name && !replaced {
                        result.push_str(&encoded_pair);
                        replaced = true;
                    } else {
                        result.push_str(segment);
                    }
                }

                if !replaced {
                    result.push('&');
                    result.push_str(&encoded_pair);
                }

                *request_path = result;
            }
        }
    }

    if let Some(frag) = fragment {
        request_path.push_str(&frag);
    }
}

// ── Path injection ──────────────────────────────────────────────────────

/// Reject secret values that would reshape the URL if substituted into the path
/// raw. Path secrets are injected verbatim (so e.g. a Telegram token's `:`
/// survives), so any path-structural delimiter, percent sign, space, or control
/// character in the resolved value would corrupt or redirect the request — fail
/// safe instead. Covers values whose source (e.g. 1Password) is unknown at write
/// time, so this is the authoritative guard.
fn is_path_safe(value: &str) -> bool {
    !value
        .chars()
        .any(|c| matches!(c, '/' | '?' | '#' | '%' | ' ') || c.is_control())
}

/// Split a `path[?query][#fragment]` string into the path portion and the
/// remainder, so path rewriting never touches the query or fragment.
fn split_path_suffix(request_path: &str) -> (&str, &str) {
    match request_path.find(['?', '#']) {
        Some(pos) => request_path.split_at(pos),
        None => (request_path, ""),
    }
}

/// Template-mode path injection. Splits `template` on its single `{value}` hole,
/// requires the request path to start with the literal prefix (and, if present,
/// the literal suffix immediately after the hole), then replaces the hole — the
/// run of characters up to the next `/` — with the secret. Substitution is raw
/// (the secret must be path-safe). Returns `true` if the path was rewritten.
fn apply_set_path(request_path: &mut String, template: &str, value: &str) -> bool {
    const HOLE: &str = "{value}";

    let mut parts = template.splitn(2, HOLE);
    let prefix = parts.next().unwrap_or("");
    let Some(suffix) = parts.next() else {
        warn!("set_path skipped: template has no {{value}} placeholder");
        return false;
    };
    if suffix.contains(HOLE) {
        warn!("set_path skipped: template must contain exactly one {{value}} placeholder");
        return false;
    }
    if !is_path_safe(value) {
        warn!("set_path skipped: secret value is not path-safe");
        return false;
    }

    let (path, rest) = split_path_suffix(request_path);

    // The prefix is anchored at the start of the path.
    let Some(after_prefix) = path.strip_prefix(prefix) else {
        return false;
    };
    // The hole spans up to the next `/` (one segment / segment-suffix).
    let hole_len = after_prefix.find('/').unwrap_or(after_prefix.len());
    let after_hole = &after_prefix[hole_len..];
    // A literal suffix in the template must follow the hole.
    if !after_hole.starts_with(suffix) {
        return false;
    }

    let new_path = format!("{prefix}{value}{after_hole}");
    // Defense-in-depth: never emit a path that lost its leading `/`, which would
    // fuse with the host when the upstream URL is built (`scheme://host{path}`).
    if !new_path.starts_with('/') {
        warn!("set_path skipped: rewritten path would not start with /");
        return false;
    }
    *request_path = format!("{new_path}{rest}");
    true
}

type RegexCache = DashMap<String, Option<Arc<Regex>>>;

/// At most this many compiled patterns per process. Patterns come from
/// stored secrets, which a tenant can add and rotate without end, so the
/// cache has a bound. A full cache is emptied: every pattern still in use
/// is compiled once more on its next request.
const MAX_CACHED_REGEXES: usize = 4096;

/// Process-global cache of compiled path-rewrite regexes. Compile *failures*
/// (`None`) are cached too, so an invalid pattern isn't recompiled on every
/// request.
fn regex_cache() -> &'static RegexCache {
    static CACHE: OnceLock<RegexCache> = OnceLock::new();
    CACHE.get_or_init(DashMap::new)
}

fn compiled_regex(pattern: &str) -> Option<Arc<Regex>> {
    compiled_regex_in(regex_cache(), MAX_CACHED_REGEXES, pattern)
}

fn compiled_regex_in(cache: &RegexCache, max_entries: usize, pattern: &str) -> Option<Arc<Regex>> {
    if let Some(entry) = cache.get(pattern) {
        return entry.clone();
    }
    let compiled = match Regex::new(pattern) {
        Ok(re) => Some(Arc::new(re)),
        Err(e) => {
            warn!(error = %e, "replace_path_regex skipped: invalid pattern");
            None
        }
    };
    if cache.len() >= max_entries {
        cache.clear();
    }
    cache.insert(pattern.to_string(), compiled.clone());
    compiled
}

/// Regex-mode path injection (advanced). Applies `pattern`/`replacement` to the
/// path portion only. The secret is substituted at the `{value}` positions of the
/// replacement template, split out before `$N` expansion — so neither a `$` in the
/// secret nor a `{value}` inside a captured group is ever reinterpreted. First
/// match only. Returns `true` if the path was rewritten.
fn apply_replace_path_regex(
    request_path: &mut String,
    pattern: &str,
    replacement: &str,
    value: &str,
) -> bool {
    if !is_path_safe(value) {
        warn!("replace_path_regex skipped: secret value is not path-safe");
        return false;
    }
    let Some(re) = compiled_regex(pattern) else {
        return false;
    };

    let (path, rest) = split_path_suffix(request_path);
    let rewritten = re.replace(path, |caps: &regex::Captures| {
        // Substitute the secret only at the `{value}` positions of the replacement
        // *template* — split out before `$N` expansion — so neither a `$` in the
        // secret nor a `{value}` that appears inside a captured group is ever
        // reinterpreted: the secret lands only where the operator put `{value}`.
        let mut out = String::new();
        for (i, segment) in replacement.split("{value}").enumerate() {
            if i > 0 {
                out.push_str(value);
            }
            caps.expand(segment, &mut out);
        }
        out
    });

    match rewritten {
        // No match — the path is unchanged, so nothing was injected.
        Cow::Borrowed(_) => false,
        // Defense-in-depth: never emit a path that lost its leading `/`, which
        // would fuse with the host when the upstream URL is built.
        Cow::Owned(new_path) if !new_path.starts_with('/') => {
            warn!("replace_path_regex skipped: rewritten path would not start with /");
            false
        }
        Cow::Owned(new_path) => {
            *request_path = format!("{new_path}{rest}");
            true
        }
    }
}

/// Check if a request path matches a rule's path pattern.
///
/// Supported patterns (checked in order):
/// - `"*"` — matches any path
/// - `"/a/*/b"` — segment wildcard (`*` matches one segment, e.g. `/repos/*/issues`)
/// - `"/a/*/b/"` — segment wildcard ending in `/`: also matches `/a/x/b` (same
///   depth, never deeper; see `segment_wildcard_matches`)
/// - `"/a/*/b/*:action"` — segment wildcard with in-segment glob (`*:predict` matches `ep123:predict`)
/// - `"/foo/*/bar/*"` — mixed (segment globs + trailing wildcard matches 1+ segments)
/// - `"/prefix/*"` — prefix with path boundary (`/v1/*` matches `/v1/foo` but not `/v1beta`)
/// - `"/prefix*"` — glob prefix (`/v1.0/me/messages*` matches `/v1.0/me/messages/123`)
/// - exact match — path must equal pattern exactly
///
/// Query strings in `request_path` are stripped before comparison. Both sides
/// are taken as settled (`settled_path`).
pub fn path_matches(request_path: &str, pattern: &str) -> bool {
    let path = request_path.split('?').next().unwrap_or(request_path);
    if pattern == "*" {
        return true;
    }
    if has_mid_path_wildcard(pattern) {
        return segment_wildcard_matches(path, pattern);
    }
    if let Some(prefix) = pattern.strip_suffix("/*") {
        return path == prefix
            || (path.starts_with(prefix) && path.as_bytes().get(prefix.len()) == Some(&b'/'));
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return path.starts_with(prefix);
    }
    path == pattern
}

/// [`path_matches`], also for the other spellings some services take as the
/// same path: letter case, a repeated, trailing or encoded slash, an escape
/// inside an escape, a space at the end, an extension (`/issues.json`), a
/// parameter (`/issues;v=1`).
///
/// For rules that restrict only. A service that reads one of these spellings
/// as the restricted endpoint must not get past the rule by it, and a service
/// that does not would have no such endpoint. A rule that allows, and a key's
/// path, stay exact. Mirrored in `packages/api/src/lib/path-match.ts`.
pub fn path_matches_loosely(request_path: &str, pattern: &str) -> bool {
    if path_matches(request_path, pattern) {
        return true;
    }
    let path = request_path.split('?').next().unwrap_or(request_path);
    // One spelling on both sides (most requests): the exact answer stands.
    if has_one_spelling(path) && has_one_spelling(pattern) {
        return false;
    }
    let path = settled_path::read_leniently(path);
    let pattern = settled_path::read_leniently(pattern);
    matches_folded(&path, &pattern)
        || ((path.contains("%2f") || pattern.contains("%2f"))
            && matches_folded(&path.replace("%2f", "/"), &pattern.replace("%2f", "/")))
}

fn matches_folded(path: &str, pattern: &str) -> bool {
    let (path, pattern) = (bare_segments(path), bare_segments(pattern));
    // A pattern with a wildcard gives its trailing slash a meaning (it pins
    // the depth), and matches without it already.
    let pattern = if pattern.contains('*') {
        &pattern
    } else {
        without_tail(&pattern)
    };
    let whole = without_tail(&path);
    path_matches(&path, pattern)
        || path_matches(whole, pattern)
        || without_extension(whole).is_some_and(|stem| path_matches(stem, pattern))
}

/// Whether a lenient service would read `path` in no other way.
fn has_one_spelling(path: &str) -> bool {
    let last = path.rsplit('/').next().unwrap_or(path);
    !last.is_empty()
        && !last.contains('.')
        && !path.contains("//")
        && !path
            .bytes()
            .any(|b| b.is_ascii_uppercase() || matches!(b, b'%' | b'+' | b';'))
}

/// `path` with every run of slashes as one, and no parameters on a segment.
fn bare_segments(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut in_parameter = false;
    for c in path.chars() {
        in_parameter = c != '/' && (in_parameter || c == ';');
        if !in_parameter && (c != '/' || !out.ends_with('/')) {
            out.push(c);
        }
    }
    out
}

/// `path` without the slash or spaces at its end (`+` is a space to some).
fn without_tail(path: &str) -> &str {
    // The first byte is the slash every path starts with.
    let end = path.trim_end_matches(['/', ' ', '+']).len().max(1);
    path.get(..end).unwrap_or(path)
}

/// `path` without the extension of its last segment, if it has one.
fn without_extension(path: &str) -> Option<&str> {
    let (stem, extension) = path.rsplit_once('.')?;
    (!extension.contains('/') && !stem.ends_with('/')).then_some(stem)
}

fn has_mid_path_wildcard(pattern: &str) -> bool {
    pattern
        .find('*')
        .is_some_and(|first| first + 1 < pattern.len())
}

/// Match patterns with `*` wildcards in path segments. Each `*` matches
/// any characters within a single segment (no `/` crossing), except a
/// trailing standalone `*` which matches one or more remaining segments.
///
/// - `*` as a full segment matches any segment
/// - `*:predict` matches `abc:predict` (glob within a segment)
/// - trailing `*` matches 1+ remaining segments
/// - a pattern ending in `/` matches with OR without that trailing slash, at
///   the SAME depth: `/sobjects/*/` matches `/sobjects/Contact/` and
///   `/sobjects/Contact`, never `/sobjects/Contact/003xx`. The trailing slash
///   exists to pin depth (a terminal `*` would otherwise take 1+ segments),
///   and APIs such as Salesforce and Sentry accept both spellings of the same
///   endpoint. Mirrored in `packages/api/src/lib/path-match.ts`.
fn segment_wildcard_matches(path: &str, pattern: &str) -> bool {
    let mut path_segs: Vec<&str> = path.split('/').collect();
    let pat_segs: Vec<&str> = pattern.split('/').collect();

    // Slash-optional: a pattern ending in `/` (last segment empty) also
    // accepts the same path without its trailing slash, by matching as if the
    // empty last segment were there. The depth check below stays exact, so
    // this never lets the pattern reach one segment deeper.
    if pat_segs.len() > 1
        && pat_segs.last() == Some(&"")
        && path_segs.last() != Some(&"")
        && path_segs.len() + 1 == pat_segs.len()
    {
        path_segs.push("");
    }

    let trailing_wild = pat_segs.last() == Some(&"*");
    let fixed_pats = if trailing_wild {
        &pat_segs[..pat_segs.len() - 1]
    } else {
        &pat_segs[..]
    };

    if trailing_wild {
        if path_segs.len() < fixed_pats.len() + 1 {
            return false;
        }
    } else if path_segs.len() != pat_segs.len() {
        return false;
    }

    for (pat, seg) in fixed_pats.iter().zip(path_segs.iter()) {
        if !segment_matches(seg, pat) {
            return false;
        }
    }
    true
}

fn segment_matches(segment: &str, pattern: &str) -> bool {
    match pattern.find('*') {
        None => segment == pattern,
        Some(pos) => {
            let prefix = &pattern[..pos];
            let suffix = &pattern[pos + 1..];
            segment.starts_with(prefix)
                && segment.ends_with(suffix)
                && segment.len() >= prefix.len() + suffix.len()
        }
    }
}

// ── Tests ───────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    /// A full regex cache is emptied before the next pattern goes in, so it
    /// never holds more than its bound, and a pattern still compiles after.
    #[test]
    fn the_regex_cache_is_bounded() {
        let cache = super::RegexCache::new();
        for pattern in ["^/a$", "^/b$", "(", "^/c$", "^/d$"] {
            super::compiled_regex_in(&cache, 2, pattern);
            assert!(cache.len() <= 2, "{} entries", cache.len());
        }
        assert!(super::compiled_regex_in(&cache, 2, "^/a$").is_some());
        assert!(super::compiled_regex_in(&cache, 2, "(").is_none());
    }

    use hyper::Method;

    use super::*;

    // ── Session token extraction ──────────────────────────────────────────

    /// Helper: build a minimal request with an optional Proxy-Authorization header.
    fn request_with_proxy_auth(auth: Option<&str>) -> Request<()> {
        let mut builder = Request::builder()
            .method(Method::CONNECT)
            .uri("example.com:443");
        if let Some(value) = auth {
            builder = builder.header("proxy-authorization", value);
        }
        builder.body(()).expect("build request")
    }

    fn encode_basic_auth(token: &str) -> String {
        // Convention: dummy username "x", token as password (like GitHub/GitLab)
        let encoded = base64::engine::general_purpose::STANDARD.encode(format!("x:{token}"));
        format!("Basic {encoded}")
    }

    /// The token the credential carries, for the shape tests below.
    fn token_of<T>(req: &Request<T>) -> Option<String> {
        extract_proxy_credential(req).map(|c| c.token)
    }

    #[test]
    fn extract_token_valid() {
        // Standard format: x:token (token in password field)
        let req = request_with_proxy_auth(Some(&encode_basic_auth("not-a-onecli-token")));
        assert_eq!(token_of(&req).as_deref(), Some("not-a-onecli-token"));
    }

    #[test]
    fn extract_token_from_the_username_with_an_empty_password() {
        // The token in the username field, with an empty password.
        let encoded = base64::engine::general_purpose::STANDARD.encode("not-a-onecli-token:");
        let req = request_with_proxy_auth(Some(&format!("Basic {encoded}")));
        assert_eq!(token_of(&req).as_deref(), Some("not-a-onecli-token"));
    }

    #[test]
    fn extract_token_without_colon() {
        // Some clients might send just the token without ":"
        let encoded = base64::engine::general_purpose::STANDARD.encode("not-a-onecli-token");
        let req = request_with_proxy_auth(Some(&format!("Basic {encoded}")));
        assert_eq!(token_of(&req).as_deref(), Some("not-a-onecli-token"));
    }

    #[test]
    fn extract_token_missing_header() {
        let req = request_with_proxy_auth(None);
        assert_eq!(extract_proxy_credential(&req), None);
    }

    #[test]
    fn extract_token_wrong_scheme() {
        let req = request_with_proxy_auth(Some("Bearer some_token"));
        assert_eq!(extract_proxy_credential(&req), None);
    }

    /// A scheme's name has no case (RFC 9110, 11.1). PySocks writes it in
    /// lower case, and a client refused for that never reaches the gateway.
    #[test]
    fn extract_token_whatever_the_case_of_the_scheme() {
        let pair = encode_basic_auth("not-a-onecli-token");
        let encoded = pair.strip_prefix("Basic ").expect("a Basic pair");
        for scheme in ["Basic", "basic", "BASIC"] {
            let req = request_with_proxy_auth(Some(&format!("{scheme} {encoded}")));
            assert_eq!(
                token_of(&req).as_deref(),
                Some("not-a-onecli-token"),
                "{scheme}"
            );
        }
        // Still only this scheme, and only as a word of its own.
        for other in [format!("Basically {encoded}"), format!("Basic{encoded}")] {
            let req = request_with_proxy_auth(Some(&other));
            assert_eq!(extract_proxy_credential(&req), None, "{other}");
        }
    }

    #[test]
    fn extract_token_invalid_base64() {
        let req = request_with_proxy_auth(Some("Basic !!!not-base64!!!"));
        assert_eq!(extract_proxy_credential(&req), None);
    }

    #[test]
    fn extract_token_empty_value() {
        let encoded = base64::engine::general_purpose::STANDARD.encode(":");
        let req = request_with_proxy_auth(Some(&format!("Basic {encoded}")));
        // Empty token (just ":") → returns Some("") which the caller rejects
        assert_eq!(token_of(&req).as_deref(), Some(""));
    }

    /// The username surfaces only when the pair really had one: the two
    /// legacy shapes (token as username, bare token) carry no username, so
    /// a token that happens to equal "open" can never select the lane.
    #[test]
    fn credential_surfaces_the_username_only_in_the_user_password_shape() {
        let standard = request_with_proxy_auth(Some(&encode_basic_auth("not-a-onecli-token")));
        assert_eq!(
            extract_proxy_credential(&standard),
            Some(ProxyCredential {
                user: Some("x".to_string()),
                token: "not-a-onecli-token".to_string(),
            })
        );

        let legacy = base64::engine::general_purpose::STANDARD.encode("open:");
        let legacy = request_with_proxy_auth(Some(&format!("Basic {legacy}")));
        assert_eq!(
            extract_proxy_credential(&legacy),
            Some(ProxyCredential {
                user: None,
                token: "open".to_string(),
            })
        );

        let bare = base64::engine::general_purpose::STANDARD.encode("open");
        let bare = request_with_proxy_auth(Some(&format!("Basic {bare}")));
        assert_eq!(
            extract_proxy_credential(&bare),
            Some(ProxyCredential {
                user: None,
                token: "open".to_string(),
            })
        );
    }

    /// The lane is an exact-match protocol switch: only the literal `open`
    /// username opens it. Case, whitespace, prefixes and the legacy no-user
    /// shapes all stay on the MITM lane: a lane change must never be the
    /// side effect of a typo.
    #[test]
    fn lane_opens_only_on_the_exact_open_username() {
        assert_eq!(ProxyLane::from_user(Some("open")), ProxyLane::Open);
        for user in [
            Some("x"),
            Some("agent"),
            Some("Open"),
            Some("OPEN"),
            Some(" open"),
            Some("open "),
            Some("open-browser"),
            Some(""),
            None,
        ] {
            assert_eq!(ProxyLane::from_user(user), ProxyLane::Mitm, "user {user:?}");
        }

        let open = base64::engine::general_purpose::STANDARD.encode("open:not-a-onecli-token");
        let open = request_with_proxy_auth(Some(&format!("Basic {open}")));
        assert_eq!(
            extract_proxy_credential(&open).map(|c| c.lane()),
            Some(ProxyLane::Open)
        );
        let x = request_with_proxy_auth(Some(&encode_basic_auth("not-a-onecli-token")));
        assert_eq!(
            extract_proxy_credential(&x).map(|c| c.lane()),
            Some(ProxyLane::Mitm)
        );
    }

    /// A `service-<id>` username names one service; every other shape names
    /// none. The id never comes from the token, and a malformed one is
    /// ignored rather than trusted.
    #[test]
    fn service_id_comes_only_from_a_well_formed_username() {
        let with_user = |user: Option<&str>| ProxyCredential {
            user: user.map(str::to_string),
            token: "not-a-onecli-token".to_string(),
        };
        for (user, want) in [
            (Some("service-conn_9f2c1b"), Some("conn_9f2c1b")),
            (
                Some("service-0d2c9a4e-8b1f-4c3a-9e7d-5a6b7c8d9e0f"),
                Some("0d2c9a4e-8b1f-4c3a-9e7d-5a6b7c8d9e0f"),
            ),
            (Some("service-"), None),
            (Some("service-a.b"), None),
            (Some("service-a b"), None),
            (Some("service-a/../b"), None),
            (Some("Connection-abc"), None),
            (Some("x"), None),
            (Some("open"), None),
            (None, None),
        ] {
            assert_eq!(with_user(user).service_id(), want, "user {user:?}");
        }

        let longest = format!("service-{}", "a".repeat(128));
        assert_eq!(
            with_user(Some(&longest)).service_id().map(str::len),
            Some(128)
        );
        let too_long = format!("service-{}", "a".repeat(129));
        assert_eq!(with_user(Some(&too_long)).service_id(), None);
    }

    /// A username says each thing in a word of its own, in any order, and
    /// is read whole or not read: one with a word that says nothing, or
    /// with half of a run, asks for nothing.
    #[test]
    fn a_username_names_a_service_and_a_run_only_when_every_word_reads() {
        const RUN: &str = "Zm9vYmFyYmF6cXV4MTIzNA";
        // "gh pr list"
        const LINE: &str = "Z2ggcHIgbGlzdA";
        let asks = |user: Option<&str>| {
            let credential = ProxyCredential {
                user: user.map(str::to_string),
                token: "not-a-onecli-token".to_string(),
            };
            (
                credential.service_id().map(str::to_string),
                credential.exec_run().map(|run| (run.id, run.command)),
            )
        };
        let service = |id: &str| Some(id.to_string());
        let run = || Some((RUN.to_string(), "gh pr list".to_string()));
        let user = |words: &[&str]| words.join(".");
        let (run_word, line_word) = (format!("run-{RUN}"), format!("cmd-{LINE}"));
        for (user, want) in [
            (user(&[&run_word, &line_word]), (None, run())),
            (user(&[&line_word, &run_word]), (None, run())),
            (
                user(&["service-c1", &run_word, &line_word]),
                (service("c1"), run()),
            ),
            (
                user(&[&run_word, "service-c1", &line_word]),
                (service("c1"), run()),
            ),
            (user(&["service-c1"]), (service("c1"), None)),
            // Half of a run is no run, and the name is not read at all.
            (user(&[&run_word]), (None, None)),
            (user(&[&line_word]), (None, None)),
            (user(&["service-c1", &run_word]), (None, None)),
            // A word that does not read, or one said twice.
            (user(&["run-short", &line_word]), (None, None)),
            (user(&[&run_word, "cmd-not base64"]), (None, None)),
            (user(&[&run_word, "cmd-"]), (None, None)),
            (user(&[&run_word, &run_word, &line_word]), (None, None)),
            (user(&[&run_word, &line_word, &line_word]), (None, None)),
            (user(&["service-c1", "service-c2"]), (None, None)),
            (user(&["service-c1", "x"]), (None, None)),
            (user(&["service-c1", ""]), (None, None)),
            // A word the gateway once read is a word it does not know.
            (user(&["hold"]), (None, None)),
            (user(&["hold", "service-c1"]), (None, None)),
            // The names that ask for nothing still do.
            (user(&["x"]), (None, None)),
            (user(&["open"]), (None, None)),
            (user(&[""]), (None, None)),
        ] {
            assert_eq!(asks(Some(&user)), want, "user {user:?}");
        }
        assert_eq!(asks(None), (None, None));
    }

    /// Saying a run keeps the session on the MITM lane: only there does the
    /// gateway read a call that could wait for a person.
    #[test]
    fn a_username_that_says_a_run_stays_on_the_mitm_lane() {
        let user = "service-c1.run-Zm9vYmFyYmF6cXV4MTIzNA.cmd-Z2ggcHIgbGlzdA";
        let encoded =
            base64::engine::general_purpose::STANDARD.encode(format!("{user}:not-a-onecli-token"));
        let req = request_with_proxy_auth(Some(&format!("Basic {encoded}")));
        let credential = extract_proxy_credential(&req).expect("a credential");
        assert_eq!(credential.lane(), ProxyLane::Mitm);
        assert_eq!(credential.service_id(), Some("c1"));
        assert_eq!(credential.exec_run().expect("a run").command, "gh pr list");
    }

    /// Naming a service keeps the session on the MITM lane: the choice is
    /// only meaningful where the gateway reads the requests.
    #[test]
    fn a_connection_username_stays_on_the_mitm_lane() {
        let encoded =
            base64::engine::general_purpose::STANDARD.encode("service-c1:not-a-onecli-token");
        let req = request_with_proxy_auth(Some(&format!("Basic {encoded}")));
        let cred = extract_proxy_credential(&req).expect("credential");
        assert_eq!(cred.lane(), ProxyLane::Mitm);
        assert_eq!(cred.service_id(), Some("c1"));
        assert_eq!(cred.token, "not-a-onecli-token");
    }

    /// A credential one `?` away from a log line must never print its token,
    /// nor its username: that can carry a command's line.
    #[test]
    fn credential_debug_redacts_the_token_and_the_username() {
        let cred = ProxyCredential {
            user: Some("run-Zm9vYmFyYmF6cXV4MTIzNA.cmd-Z2ggcHIgbGlzdA".to_string()),
            token: "not-a-onecli-token-secret".to_string(),
        };
        let shown = format!("{cred:?}");
        assert!(shown.contains("Mitm"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
        assert!(!shown.contains("not-a-onecli-token-secret"), "{shown}");
        assert!(!shown.contains("Z2ggcHIgbGlzdA"), "{shown}");
    }

    // ── path_matches ────────────────────────────────────────────────────

    #[test]
    fn path_wildcard_matches_everything() {
        assert!(path_matches("/v1/messages", "*"));
        assert!(path_matches("/", "*"));
        assert!(path_matches("/any/path/here", "*"));
    }

    #[test]
    fn path_prefix_wildcard() {
        assert!(path_matches("/v1/messages", "/v1/*"));
        assert!(path_matches("/v1/", "/v1/*"));
        assert!(path_matches("/v1/completions/stream", "/v1/*"));
        // The prefix itself without trailing slash
        assert!(path_matches("/v1", "/v1/*"));
    }

    #[test]
    fn path_prefix_wildcard_rejects_non_matching() {
        assert!(!path_matches("/v2/messages", "/v1/*"));
        assert!(!path_matches("/", "/v1/*"));
        assert!(!path_matches("/v1beta/foo", "/v1/*"));
    }

    #[test]
    fn path_exact() {
        assert!(path_matches("/v1/messages", "/v1/messages"));
        assert!(!path_matches("/v1/messages/", "/v1/messages"));
        assert!(!path_matches("/v1/other", "/v1/messages"));
    }

    #[test]
    fn path_glob_prefix() {
        // "/v1.0/me/messages*" — generated by build_app_injection_rules for path_prefix providers
        assert!(path_matches("/v1.0/me/messages", "/v1.0/me/messages*"));
        assert!(path_matches("/v1.0/me/messages/123", "/v1.0/me/messages*"));
        assert!(path_matches(
            "/v1.0/me/messages/123/attachments",
            "/v1.0/me/messages*"
        ));
        assert!(!path_matches("/v1.0/me/mailFolders", "/v1.0/me/messages*"));
        assert!(!path_matches("/v1.0/me/", "/v1.0/me/messages*"));
    }

    #[test]
    fn path_glob_prefix_with_query_string() {
        assert!(path_matches(
            "/v1.0/me/messages?$top=10&$select=subject",
            "/v1.0/me/messages*"
        ));
    }

    #[test]
    fn path_segment_wildcard() {
        // "/repos/*/issues" — mid-path segment wildcard for app permissions
        assert!(path_matches("/repos/myrepo/issues", "/repos/*/issues"));
        assert!(path_matches("/repos/other-repo/issues", "/repos/*/issues"));
        assert!(!path_matches("/repos/myrepo/pulls", "/repos/*/issues"));
        assert!(!path_matches("/repos/issues", "/repos/*/issues"));
        assert!(!path_matches("/repos/myrepo/sub/issues", "/repos/*/issues"));
    }

    #[test]
    fn path_segment_wildcard_multiple() {
        // Multiple segment wildcards
        assert!(path_matches(
            "/repos/myrepo/issues/123/comments",
            "/repos/*/issues/*/comments"
        ));
        assert!(!path_matches(
            "/repos/myrepo/issues/comments",
            "/repos/*/issues/*/comments"
        ));
        assert!(!path_matches(
            "/repos/myrepo/pulls/123/comments",
            "/repos/*/issues/*/comments"
        ));
    }

    #[test]
    fn path_segment_wildcard_with_query_string() {
        assert!(path_matches(
            "/repos/myrepo/issues?state=open",
            "/repos/*/issues"
        ));
    }

    #[test]
    fn path_matches_shared_parity_corpus() {
        // The SAME cases the TS port asserts (packages/api/src/lib/
        // path-match-parity.test.ts). `include_str!` resolves relative to this
        // file (apps/gateway/crates/inject/src/), so five `..` reach the repo
        // root. A divergence means the gateway enforces something other than
        // what the API believes it granted.
        const CORPUS: &str =
            include_str!("../../../../../packages/api/src/lib/path-match-cases.json");
        #[derive(serde::Deserialize)]
        struct Case {
            path: String,
            pattern: String,
            want: bool,
        }
        #[derive(serde::Deserialize)]
        struct Settled {
            path: String,
            want: String,
        }
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Corpus {
            cases: Vec<Case>,
            loose_cases: Vec<Case>,
            settled_cases: Vec<Settled>,
        }
        let corpus: Corpus = serde_json::from_str(CORPUS).expect("parse path-match corpus");
        assert!(corpus.cases.len() > 20, "corpus unexpectedly small");
        assert!(corpus.loose_cases.len() > 20, "corpus unexpectedly small");
        assert!(corpus.settled_cases.len() > 10, "corpus unexpectedly small");
        for case in corpus.settled_cases {
            assert_eq!(settled_path::settled(&case.path), case.want);
        }
        for (cases, matches) in [
            (corpus.cases, path_matches as fn(&str, &str) -> bool),
            (corpus.loose_cases, path_matches_loosely),
        ] {
            for case in cases {
                assert_eq!(
                    matches(&case.path, &case.pattern),
                    case.want,
                    "{} vs {}",
                    case.path,
                    case.pattern
                );
            }
        }
    }

    #[test]
    fn path_segment_wildcard_trailing_slash_is_optional_at_the_same_depth() {
        let create = "/services/data/v*/sobjects/*/";
        // Both spellings of Salesforce's create URL.
        assert!(path_matches(
            "/services/data/v59.0/sobjects/Contact/",
            create
        ));
        assert!(path_matches(
            "/services/data/v59.0/sobjects/Contact",
            create
        ));
        assert!(path_matches(
            "/services/data/v59.0/sobjects/Contact?x=1",
            create
        ));
        // Never one segment deeper: a record id stays out of a create permission.
        assert!(!path_matches(
            "/services/data/v59.0/sobjects/Contact/003xx",
            create
        ));
        assert!(!path_matches(
            "/services/data/v59.0/sobjects/Contact/003xx/",
            create
        ));
        assert!(!path_matches("/services/data/v59.0/sobjects", create));
        // Sentry's slash-terminated endpoints accept the slashless spelling.
        assert!(path_matches(
            "/api/0/projects/acme/web/issues",
            "/api/0/projects/*/*/issues/"
        ));
        assert!(!path_matches(
            "/api/0/projects/acme/issues",
            "/api/0/projects/*/*/issues/"
        ));
        // Patterns without a trailing slash are unchanged.
        assert!(!path_matches("/repos/r/issues/", "/repos/*/issues"));
    }

    #[test]
    fn path_segment_wildcard_trailing() {
        // "/gmail/v1/users/*/messages/*" — mid-path wildcard + trailing segment wildcard
        assert!(path_matches(
            "/gmail/v1/users/me/messages/abc123",
            "/gmail/v1/users/*/messages/*"
        ));
        assert!(!path_matches(
            "/gmail/v1/users/me/messages",
            "/gmail/v1/users/*/messages/*"
        ));
        assert!(!path_matches(
            "/gmail/v1/users/me/threads/abc123",
            "/gmail/v1/users/*/messages/*"
        ));
    }

    #[test]
    fn path_segment_glob_suffix() {
        // "/v1/documents/*:batchUpdate" — `*` matches prefix within segment
        assert!(path_matches(
            "/v1/documents/doc123:batchUpdate",
            "/v1/documents/*:batchUpdate"
        ));
        assert!(!path_matches(
            "/v1/documents/doc123:getContent",
            "/v1/documents/*:batchUpdate"
        ));
        assert!(!path_matches(
            "/v1/documents/doc123",
            "/v1/documents/*:batchUpdate"
        ));
    }

    #[test]
    fn path_segment_glob_compound() {
        // "/v1/projects/*/locations/*/endpoints/*:predict" — real Vertex AI pattern
        assert!(path_matches(
            "/v1/projects/my-proj/locations/us-central1/endpoints/ep123:predict",
            "/v1/projects/*/locations/*/endpoints/*:predict"
        ));
        assert!(!path_matches(
            "/v1/projects/my-proj/locations/us-central1/endpoints/ep123:explain",
            "/v1/projects/*/locations/*/endpoints/*:predict"
        ));
    }

    /// Regression guard for app-permission catalog patterns: each pattern must
    /// match the REAL request path its operation produces. A `*` matches exactly
    /// one path segment, so a pattern with too few segments silently never
    /// matches and the permission becomes a no-op. These cases encode endpoints
    /// verified against official provider docs; see
    /// `packages/api/src/apps/app-permissions/*`.
    #[test]
    fn app_permission_patterns_match_real_endpoints() {
        // GitHub REST nests under /repos/{owner}/{repo}/... (two path params).
        assert!(path_matches(
            "/repos/octocat/hello/pulls",
            "/repos/*/*/pulls"
        ));
        assert!(path_matches(
            "/repos/octocat/hello/issues",
            "/repos/*/*/issues"
        ));
        assert!(path_matches(
            "/repos/octocat/hello/issues/42/comments",
            "/repos/*/*/issues/*/comments"
        ));
        // Branch ref contains a slash (heads/<branch>); trailing * absorbs it.
        assert!(path_matches(
            "/repos/octocat/hello/git/refs/heads/main",
            "/repos/*/*/git/refs/*"
        ));
        // The old one-param shapes must NOT match real two-param paths.
        assert!(!path_matches(
            "/repos/octocat/hello/pulls",
            "/repos/*/pulls"
        ));
        assert!(!path_matches(
            "/repos/octocat/hello/issues",
            "/repos/*/issues"
        ));
        // GitHub git-over-HTTPS: POST to {owner}/{repo}.git/git-upload-pack.
        assert!(path_matches(
            "/octocat/hello.git/git-upload-pack",
            "/*/*/git-upload-pack"
        ));

        // Confluence Cloud via OAuth 3LO is served under /ex/confluence/{cloudid}.
        assert!(path_matches(
            "/ex/confluence/abc123/wiki/api/v2/pages/77",
            "/ex/confluence/*/wiki/api/v2/pages/*"
        ));
        assert!(path_matches(
            "/ex/confluence/abc123/wiki/rest/api/search",
            "/ex/confluence/*/wiki/rest/api/search"
        ));
        // Bare /wiki/... (missing the cloudid prefix) was the systemic bug.
        assert!(!path_matches(
            "/ex/confluence/abc123/wiki/api/v2/pages/77",
            "/wiki/api/v2/pages/*"
        ));

        // Jira Cloud JQL search migrated from /search to /search/jql.
        assert!(path_matches(
            "/ex/jira/abc123/rest/api/3/search/jql",
            "/ex/jira/*/rest/api/3/search/jql"
        ));

        // Sentry project issues nest under {org}/{project} (two slugs).
        assert!(path_matches(
            "/api/0/projects/acme/web/issues/",
            "/api/0/projects/*/*/issues/"
        ));
        assert!(!path_matches(
            "/api/0/projects/acme/web/issues/",
            "/api/0/projects/*/issues/"
        ));

        // Docker Hub destructive ops live on /v2/repositories/{ns}/{repo}/.
        assert!(path_matches(
            "/v2/repositories/acme/app/",
            "/v2/repositories/*/*"
        ));
        assert!(path_matches(
            "/v2/repositories/acme/app/tags/latest/",
            "/v2/repositories/*/*/tags/*"
        ));

        // Google Drive / YouTube media writes go to the /upload/... host path.
        assert!(path_matches(
            "/upload/drive/v3/files/file123",
            "/upload/drive/v3/files/*"
        ));
        assert!(path_matches(
            "/upload/youtube/v3/videos",
            "/upload/youtube/v3/videos"
        ));

        // Todoist migrated to /api/v1/...; Outlook respond aliases.
        assert!(path_matches(
            "/api/v1/tasks/abc/close",
            "/api/v1/tasks/*/close"
        ));
        assert!(path_matches(
            "/v1.0/me/events/evt1/tentativelyAccept",
            "/v1.0/me/events/*/tentativelyAccept"
        ));
    }

    #[test]
    fn path_matches_ignores_query_string() {
        assert!(path_matches("/v1/messages?api_key=sk-123", "/v1/messages"));
        assert!(path_matches("/v1/messages?api_key=sk-123", "/v1/*"));
        assert!(path_matches("/v1/messages?api_key=sk-123", "*"));
        assert!(!path_matches("/v2/messages?api_key=sk-123", "/v1/*"));
        assert!(!path_matches("/v1/messages?api_key=sk-123", "/v1/other"));
    }

    #[test]
    fn path_mid_segment_glob() {
        // Google Calendar: block POST to /calendar/v3/calendars/*/events
        assert!(path_matches(
            "/calendar/v3/calendars/primary/events",
            "/calendar/v3/calendars/*/events"
        ));
        assert!(path_matches(
            "/calendar/v3/calendars/abc123/events",
            "/calendar/v3/calendars/*/events"
        ));
        // Wrong suffix — should not match
        assert!(!path_matches(
            "/calendar/v3/calendars/primary/settings",
            "/calendar/v3/calendars/*/events"
        ));
        // Too few segments
        assert!(!path_matches(
            "/calendar/v3/calendars/events",
            "/calendar/v3/calendars/*/events"
        ));
        // Too many segments
        assert!(!path_matches(
            "/calendar/v3/calendars/primary/events/extra",
            "/calendar/v3/calendars/*/events"
        ));
    }

    #[test]
    fn path_mid_glob_with_trailing_wildcard() {
        // /calendar/v3/calendars/*/events/* — glob + trailing wildcard
        assert!(path_matches(
            "/calendar/v3/calendars/primary/events/eventId123",
            "/calendar/v3/calendars/*/events/*"
        ));
        assert!(path_matches(
            "/calendar/v3/calendars/primary/events/eventId123/instances",
            "/calendar/v3/calendars/*/events/*"
        ));
        // Must have at least one segment after "events"
        assert!(!path_matches(
            "/calendar/v3/calendars/primary/events",
            "/calendar/v3/calendars/*/events/*"
        ));
    }

    #[test]
    fn path_multiple_mid_globs() {
        assert!(path_matches(
            "/api/v1/orgs/myorg/repos/myrepo/issues",
            "/api/v1/orgs/*/repos/*/issues"
        ));
        assert!(!path_matches(
            "/api/v1/orgs/myorg/repos/myrepo/pulls",
            "/api/v1/orgs/*/repos/*/issues"
        ));
    }

    // ── apply_injections ────────────────────────────────────────────────

    fn make_rule(path_pattern: &str, injections: Vec<Injection>) -> InjectionRule {
        InjectionRule {
            path_pattern: path_pattern.to_string(),
            injections,
            secret: None,
            llm: None,
            service: None,
            allow_plain_http: false,
        }
    }

    fn set_header(name: &str, value: &str) -> Injection {
        Injection::SetHeader {
            name: name.to_string(),
            value: value.to_string().into(),
        }
    }

    // ── no credential over plain http:// ───────────────────────────────

    fn allowed(mut rule: InjectionRule) -> InjectionRule {
        rule.allow_plain_http = true;
        rule
    }

    #[test]
    fn cleartext_is_allowed_only_when_every_credential_allows_it() {
        let off = make_rule("*", vec![set_header("authorization", "t")]);
        let on = allowed(off.clone());
        // Nothing to carry: nothing to protect.
        assert!(cleartext_allowed(&[], &[], false));
        assert!(cleartext_allowed(std::slice::from_ref(&on), &[true], false));
        // Any one rule or mint not allowed refuses the whole request.
        assert!(!cleartext_allowed(std::slice::from_ref(&off), &[], false));
        assert!(!cleartext_allowed(&[on.clone(), off], &[], false));
        assert!(!cleartext_allowed(
            std::slice::from_ref(&on),
            &[false],
            false
        ));
        assert!(!cleartext_allowed(&[], &[true, false], false));
        // A skipped credential refuses even when the rest allow it.
        assert!(!cleartext_allowed(&[], &[], true));
        assert!(!cleartext_allowed(&[on], &[true], true));
    }

    // ── the services a request carried ────────────────────────────────────

    use common::service_ref::ServiceRef;

    fn from_service(pattern: &str, header: &str, service: ServiceRef) -> InjectionRule {
        InjectionRule {
            service: Some(service),
            ..make_rule(pattern, vec![set_header(header, "v")])
        }
    }

    #[test]
    fn two_applied_rules_name_both_services_once_each_in_order() {
        let rules = vec![
            from_service("*", "x-a", ServiceRef::secret("s2")),
            from_service("*", "x-b", ServiceRef::secret("s1")),
            // A second rule of the first secret: named once.
            from_service("/v1/*", "x-c", ServiceRef::secret("s2")),
        ];
        let mut headers = hyper::HeaderMap::new();
        let (count, services) =
            apply_injections_tracked(&mut headers, &mut "/v1/x".to_string(), &rules);
        assert_eq!(count, 3);
        assert_eq!(
            services,
            vec![ServiceRef::secret("s2"), ServiceRef::secret("s1")]
        );
    }

    /// The secrets the policy decides on are the secrets the request carries:
    /// `secret_ids_on_path` over the resolved rules equals the secret services
    /// `apply_injections_tracked` applies, after app rules are merged in as
    /// the forward path materializes them.
    #[test]
    fn the_secrets_decided_on_are_the_secrets_applied() {
        let secret_rules = vec![
            from_service("*", "x-a", ServiceRef::secret("s1")),
            from_service("/v1/*", "x-b", ServiceRef::secret("s2")),
            from_service("/v2/*", "x-c", ServiceRef::secret("s3")),
        ];
        let app_rules = vec![from_service("*", "x-d", ServiceRef::app_connection("c1"))];
        let merged = merge_injection_rules(app_rules, secret_rules.clone());
        for path in ["/v1/x", "/v2/y", "/other", "/v1/x?q=1"] {
            let decided = secret_ids_on_path(&secret_rules, path);
            let (_, services) = apply_injections_tracked(
                &mut hyper::HeaderMap::new(),
                &mut path.to_string(),
                &merged,
            );
            let applied: Vec<String> = services
                .into_iter()
                .filter(|i| i.kind == common::service_ref::ServiceKind::Secret)
                .map(|i| i.id)
                .collect();
            assert_eq!(decided, applied, "{path}");
        }
    }

    #[test]
    fn an_app_connection_rule_names_its_connection() {
        let rules = vec![from_service(
            "*",
            "authorization",
            ServiceRef::app_connection("conn_1"),
        )];
        let mut headers = hyper::HeaderMap::new();
        let (_, services) = apply_injections_tracked(&mut headers, &mut "/".to_string(), &rules);
        assert_eq!(services, vec![ServiceRef::app_connection("conn_1")]);
    }

    #[test]
    fn a_rule_that_applied_nothing_names_nothing() {
        let rules = vec![
            // Path does not match.
            from_service("/v2/*", "x-a", ServiceRef::secret("s1")),
            // Matches, but removing an absent header does nothing.
            InjectionRule {
                service: Some(ServiceRef::secret("s2")),
                ..make_rule("*", vec![remove_header("authorization")])
            },
            // Applies, but carries no service (an external vault's entry).
            make_rule("*", vec![set_header("x-b", "v")]),
        ];
        let mut headers = hyper::HeaderMap::new();
        let (count, services) =
            apply_injections_tracked(&mut headers, &mut "/v1/x".to_string(), &rules);
        assert_eq!(count, 1);
        assert!(services.is_empty(), "{services:?}");
    }

    // ── merge_injection_rules / secret+app coexistence (#428) ───────────

    fn apply_to(path: &str, rules: &[InjectionRule]) -> (hyper::HeaderMap, String) {
        let mut headers = hyper::HeaderMap::new();
        let mut request_path = path.to_string();
        apply_injections(&mut headers, &mut request_path, rules);
        (headers, request_path)
    }

    #[test]
    fn catch_all_pattern_is_star_or_slash_star() {
        assert!(is_catch_all_pattern("*"));
        assert!(is_catch_all_pattern("/*"));
        assert!(!is_catch_all_pattern("/youtube/*"));
        assert!(!is_catch_all_pattern("/v1*"));
        assert!(!is_catch_all_pattern(""));
    }

    #[test]
    fn rules_serve_path_matches_any_rule() {
        let rules = vec![make_rule("/youtube/*", vec![])];
        assert!(rules_serve_path(&rules, Some("/youtube/v3/search")));
        assert!(!rules_serve_path(&rules, Some("/calendar/v3/events")));
        assert!(!rules_serve_path(&rules, None));
        assert!(!rules_serve_path(&[], Some("/youtube/v3/search")));
    }

    #[test]
    fn injected_header_names_are_the_headers_a_path_gets() {
        let rules = vec![
            make_rule("/api/public/*", vec![set_header("X-API-KEY", "k")]),
            make_rule(
                "*",
                vec![
                    set_header("authorization", "Bearer t"),
                    Injection::RemoveHeader {
                        name: "cookie".into(),
                    },
                    Injection::SetParam {
                        name: "key".into(),
                        value: "p".into(),
                    },
                    set_header("x-api-key", "again"),
                ],
            ),
        ];
        assert_eq!(
            injected_header_names(&rules, "/api/public/campaign/GetAll?x=1"),
            vec!["x-api-key", "authorization"]
        );
        // The first rule's path does not match: only the catch-all's headers.
        assert_eq!(
            injected_header_names(&rules, "/UserConfiguration/GetAllExtended"),
            vec!["authorization", "x-api-key"]
        );
        assert!(injected_header_names(&[], "/").is_empty());
        // A value injection cannot set leaves the agent's own header there:
        // never listed as the credential.
        let bad = vec![make_rule("*", vec![set_header("x-api-key", "bad\nvalue")])];
        assert!(injected_header_names(&bad, "/").is_empty());
    }

    #[test]
    fn merged_disjoint_secret_and_app_rules_coexist() {
        // #428: a /youtube/* API-key secret and a /calendar/* OAuth app share
        // www.googleapis.com; each request applies only its own rule.
        let secrets = vec![make_rule(
            "/youtube/*",
            vec![Injection::SetParam {
                name: "key".to_string(),
                value: "yt-key".to_string().into(),
            }],
        )];
        let apps = vec![make_rule(
            "/calendar/*",
            vec![set_header("authorization", "Bearer app-token")],
        )];
        let merged = merge_injection_rules(apps, secrets);

        let (headers, path) = apply_to("/calendar/v3/users/me/calendarList", &merged);
        assert_eq!(headers.get("authorization").unwrap(), "Bearer app-token");
        assert!(!path.contains("key=yt-key"));

        let (headers, path) = apply_to("/youtube/v3/search", &merged);
        assert!(headers.get("authorization").is_none());
        assert!(path.contains("key=yt-key"));
    }

    #[test]
    fn specific_app_rule_beats_catch_all_secret_on_its_path() {
        let secrets = vec![make_rule(
            "*",
            vec![set_header("authorization", "ApiKey secret-key")],
        )];
        let apps = vec![make_rule(
            "/calendar/*",
            vec![set_header("authorization", "Bearer app-token")],
        )];
        let merged = merge_injection_rules(apps, secrets);

        let (headers, _) = apply_to("/calendar/v3/events", &merged);
        assert_eq!(headers.get("authorization").unwrap(), "Bearer app-token");

        // Off the app's paths the host-wide secret still applies.
        let (headers, _) = apply_to("/other/v1/x", &merged);
        assert_eq!(headers.get("authorization").unwrap(), "ApiKey secret-key");
    }

    #[test]
    fn single_source_lists_pass_through_unchanged() {
        // An app-less (or secret-less) resolution must keep its original
        // order — the specificity law applies only to real coexistence.
        let secrets = vec![
            make_rule("/v1/*", vec![set_header("authorization", "specific")]),
            make_rule("*", vec![set_header("authorization", "catch-all")]),
        ];
        assert_eq!(merge_injection_rules(vec![], secrets.clone()), secrets);

        let apps = vec![
            make_rule("/v1/*", vec![set_header("authorization", "specific")]),
            make_rule("*", vec![set_header("authorization", "catch-all")]),
        ];
        assert_eq!(merge_injection_rules(apps.clone(), vec![]), apps);
    }

    #[test]
    fn equal_specificity_keeps_secret_precedence() {
        // A pre-existing catch-all secret keeps winning over a catch-all app
        // rule — no silent credential flip for overlapping configs.
        let secrets = vec![make_rule(
            "*",
            vec![set_header("authorization", "token secret-pat")],
        )];
        let apps = vec![make_rule(
            "*",
            vec![set_header("authorization", "Bearer app-token")],
        )];
        let merged = merge_injection_rules(apps, secrets);

        let (headers, _) = apply_to("/repos/acme/x", &merged);
        assert_eq!(headers.get("authorization").unwrap(), "token secret-pat");
    }

    fn remove_header(name: &str) -> Injection {
        Injection::RemoveHeader {
            name: name.to_string(),
        }
    }

    #[test]
    fn inject_set_header() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert("accept", HeaderValue::from_static("application/json"));

        let rules = vec![make_rule("*", vec![set_header("x-api-key", "sk-ant-123")])];

        let count = apply_injections(&mut headers, &mut "/v1/messages".to_string(), &rules);
        assert_eq!(count, 1);
        assert_eq!(headers.get("x-api-key").unwrap(), "sk-ant-123");
        // Original header preserved
        assert_eq!(headers.get("accept").unwrap(), "application/json");
    }

    /// The vault key is authoritative: SetHeader must REPLACE a key the agent
    /// sent itself, never defer to it. `onecli run` hands agents that require
    /// a local provider key (e.g. OpenClaw) a placeholder ANTHROPIC_API_KEY,
    /// and users' own shell keys pass through the child env — both ride
    /// requests as x-api-key and must lose to the injected credential, or a
    /// placeholder (or stale personal key) would reach the provider and
    /// governance would silently depend on the agent's local config.
    #[test]
    fn inject_set_header_replaces_agent_supplied_key() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert(
            "x-api-key",
            HeaderValue::from_static("sk-ant-onecli-gateway-placeholder"),
        );

        let rules = vec![make_rule(
            "*",
            vec![set_header("x-api-key", "sk-ant-vault")],
        )];

        let count = apply_injections(&mut headers, &mut "/v1/messages".to_string(), &rules);
        assert_eq!(count, 1);
        assert_eq!(headers.get("x-api-key").unwrap(), "sk-ant-vault");
        // Exactly one value — insert semantics, not append (a duplicate header
        // would leak the placeholder alongside the real key).
        assert_eq!(headers.get_all("x-api-key").iter().count(), 1);
    }

    #[test]
    fn inject_set_header_overwrites_existing() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert(
            "authorization",
            HeaderValue::from_static("Bearer old-token"),
        );

        let rules = vec![make_rule(
            "*",
            vec![set_header("authorization", "Bearer new-token")],
        )];

        let count = apply_injections(&mut headers, &mut "/".to_string(), &rules);
        assert_eq!(count, 1);
        assert_eq!(headers.get("authorization").unwrap(), "Bearer new-token");
    }

    /// The rule an Anthropic OAuth token makes: the token, and its beta flag.
    fn oauth_rule() -> InjectionRule {
        oauth_rule_with("Bearer real-token")
    }

    fn oauth_rule_with(bearer: &str) -> InjectionRule {
        make_rule(
            "*",
            vec![
                set_header("authorization", bearer),
                Injection::AddHeaderItem {
                    name: "anthropic-beta".to_string(),
                    item: "oauth-2025-04-20".to_string(),
                },
            ],
        )
    }

    #[test]
    fn header_item_joins_the_clients_list_when_the_credential_goes_on() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert(
            "authorization",
            HeaderValue::from_static("Bearer placeholder"),
        );
        headers.insert(
            "anthropic-beta",
            HeaderValue::from_static("claude-code-20250219, interleaved-thinking-2025-05-14"),
        );

        let count = apply_injections(&mut headers, &mut "/".to_string(), &[oauth_rule()]);
        // The flag is not an injection of its own.
        assert_eq!(count, 1);
        assert_eq!(headers.get("authorization").unwrap(), "Bearer real-token");
        assert_eq!(
            headers.get("anthropic-beta").unwrap(),
            "claude-code-20250219,interleaved-thinking-2025-05-14,oauth-2025-04-20"
        );
    }

    #[test]
    fn header_item_is_the_whole_list_when_the_client_sent_none() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert(
            "authorization",
            HeaderValue::from_static("Bearer placeholder"),
        );

        apply_injections(&mut headers, &mut "/".to_string(), &[oauth_rule()]);
        assert_eq!(headers.get("anthropic-beta").unwrap(), "oauth-2025-04-20");
    }

    #[test]
    fn header_item_listed_already_leaves_the_header_as_sent() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert(
            "authorization",
            HeaderValue::from_static("Bearer placeholder"),
        );
        headers.insert(
            "anthropic-beta",
            HeaderValue::from_static("claude-code-20250219, OAuth-2025-04-20"),
        );

        apply_injections(&mut headers, &mut "/".to_string(), &[oauth_rule()]);
        assert_eq!(
            headers.get("anthropic-beta").unwrap(),
            "claude-code-20250219, OAuth-2025-04-20"
        );
    }

    #[test]
    fn header_item_folds_several_lines_into_one() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert(
            "authorization",
            HeaderValue::from_static("Bearer placeholder"),
        );
        headers.append("anthropic-beta", HeaderValue::from_static("a-2025-01-01"));
        headers.append("anthropic-beta", HeaderValue::from_static("b-2025-01-01"));

        apply_injections(&mut headers, &mut "/".to_string(), &[oauth_rule()]);
        let lines: Vec<_> = headers.get_all("anthropic-beta").iter().collect();
        assert_eq!(lines, ["a-2025-01-01,b-2025-01-01,oauth-2025-04-20"]);
    }

    /// A token that cannot be a header value is skipped, and its flag with
    /// it: the flag never goes on without its credential.
    #[test]
    fn header_item_never_goes_on_without_the_credential() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert(
            "anthropic-beta",
            HeaderValue::from_static("claude-code-20250219"),
        );

        let (count, services) = apply_injections_tracked(
            &mut headers,
            &mut "/".to_string(),
            &[oauth_rule_with("Bearer bad\nvalue")],
        );
        assert_eq!(count, 0);
        assert!(services.is_empty());
        assert!(headers.get("authorization").is_none());
        assert_eq!(
            headers.get("anthropic-beta").unwrap(),
            "claude-code-20250219"
        );
    }

    #[test]
    fn inject_remove_header() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert("authorization", HeaderValue::from_static("Bearer token"));
        headers.insert("accept", HeaderValue::from_static("application/json"));

        let rules = vec![make_rule(
            "*",
            vec![set_header("x-api-key", "k"), remove_header("authorization")],
        )];

        let count = apply_injections(&mut headers, &mut "/".to_string(), &rules);
        assert_eq!(count, 2);
        assert!(headers.get("authorization").is_none());
        // Other headers preserved
        assert_eq!(headers.get("accept").unwrap(), "application/json");
    }

    /// A credential that cannot be written takes what goes with it along:
    /// the agent's header it stands in for stays, no flag is added, and the
    /// rule counts as nothing and names no service. Built by the real rule
    /// builder, so an OAuth token's whole rule is what is checked.
    #[test]
    fn a_credential_that_cannot_be_written_changes_nothing() {
        let rule = InjectionRule {
            service: Some(common::service_ref::ServiceRef::secret("sub")),
            ..make_rule(
                "*",
                secret_inject::build_injections("anthropic", "sk-ant-oat01-bad\nvalue", None, None),
            )
        };
        assert!(
            rule.injections
                .iter()
                .any(|i| matches!(i, Injection::RemoveHeader { name } if name == "x-api-key")),
            "{:?}",
            rule.injections
        );
        let mut headers = hyper::HeaderMap::new();
        headers.insert("x-api-key", HeaderValue::from_static("agent-key"));
        headers.insert("anthropic-beta", HeaderValue::from_static("tools-1"));

        let (count, services) =
            apply_injections_tracked(&mut headers, &mut "/v1/messages".to_string(), &[rule]);

        assert_eq!(count, 0);
        assert!(services.is_empty(), "{services:?}");
        assert_eq!(headers.get("x-api-key").unwrap(), "agent-key");
        assert_eq!(headers.get("anthropic-beta").unwrap(), "tools-1");
        assert!(headers.get("authorization").is_none());
    }

    #[test]
    fn inject_remove_nonexistent_counts_zero() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert("accept", HeaderValue::from_static("application/json"));

        let rules = vec![make_rule(
            "*",
            vec![set_header("x-api-key", "k"), remove_header("x-not-present")],
        )];

        let count = apply_injections(&mut headers, &mut "/".to_string(), &rules);
        assert_eq!(count, 1);
    }

    #[test]
    fn inject_combined_set_and_remove() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert("authorization", HeaderValue::from_static("Bearer old"));

        let rules = vec![make_rule(
            "*",
            vec![
                set_header("x-api-key", "sk-ant-123"),
                remove_header("authorization"),
            ],
        )];

        let count = apply_injections(&mut headers, &mut "/v1/messages".to_string(), &rules);
        assert_eq!(count, 2);
        assert_eq!(headers.get("x-api-key").unwrap(), "sk-ant-123");
        assert!(headers.get("authorization").is_none());
    }

    #[test]
    fn inject_path_mismatch_skips_rule() {
        let mut headers = hyper::HeaderMap::new();

        let rules = vec![make_rule(
            "/v1/*",
            vec![set_header("x-api-key", "sk-ant-123")],
        )];

        let count = apply_injections(&mut headers, &mut "/v2/messages".to_string(), &rules);
        assert_eq!(count, 0);
        assert!(headers.get("x-api-key").is_none());
    }

    #[test]
    fn inject_multiple_rules_different_paths() {
        let mut headers = hyper::HeaderMap::new();

        let rules = vec![
            make_rule("/v1/*", vec![set_header("x-api-key", "key-v1")]),
            make_rule("/v2/*", vec![set_header("x-api-key", "key-v2")]),
        ];

        // Only the /v1 rule should match
        let count = apply_injections(&mut headers, &mut "/v1/messages".to_string(), &rules);
        assert_eq!(count, 1);
        assert_eq!(headers.get("x-api-key").unwrap(), "key-v1");
    }

    #[test]
    fn inject_no_rules_returns_zero() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert("accept", HeaderValue::from_static("*/*"));

        let count = apply_injections(&mut headers, &mut "/anything".to_string(), &[]);
        assert_eq!(count, 0);
    }

    // ── SetParam ───────────────────────────────────────────────────────

    fn set_param(name: &str, value: &str) -> Injection {
        Injection::SetParam {
            name: name.to_string(),
            value: value.to_string().into(),
        }
    }

    #[test]
    fn inject_set_param_no_existing_query() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/search".to_string();

        let rules = vec![make_rule("*", vec![set_param("api_key", "sk-123")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/v1/search?api_key=sk-123");
    }

    #[test]
    fn inject_set_param_with_existing_query() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/search?q=hello".to_string();

        let rules = vec![make_rule("*", vec![set_param("api_key", "sk-123")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert!(path.contains("q=hello"));
        assert!(path.contains("api_key=sk-123"));
        assert!(path.starts_with("/v1/search?"));
    }

    #[test]
    fn inject_set_param_replaces_existing() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/search?api_key=old-key&q=hello".to_string();

        let rules = vec![make_rule("*", vec![set_param("api_key", "new-key")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert!(path.contains("api_key=new-key"));
        assert!(!path.contains("old-key"));
        assert!(path.contains("q=hello"));
    }

    #[test]
    fn inject_set_param_path_mismatch_skips() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v2/search".to_string();

        let rules = vec![make_rule("/v1/*", vec![set_param("api_key", "sk-123")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 0);
        assert_eq!(path, "/v2/search");
    }

    #[test]
    fn inject_set_param_combined_with_header() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/search".to_string();

        let rules = vec![make_rule(
            "*",
            vec![
                set_header("x-custom", "value"),
                set_param("api_key", "sk-123"),
            ],
        )];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 2);
        assert_eq!(headers.get("x-custom").unwrap(), "value");
        assert_eq!(path, "/v1/search?api_key=sk-123");
    }

    #[test]
    fn inject_set_param_empty_query_after_qmark() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/search?".to_string();

        let rules = vec![make_rule("*", vec![set_param("api_key", "sk-123")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/v1/search?api_key=sk-123");
    }

    #[test]
    fn inject_set_param_special_chars_in_value() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/search".to_string();

        let rules = vec![make_rule("*", vec![set_param("token", "a=b&c=d")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/v1/search?token=a%3Db%26c%3Dd");
    }

    #[test]
    fn inject_set_param_special_chars_in_name() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/search".to_string();

        let rules = vec![make_rule("*", vec![set_param("my key", "value")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/v1/search?my+key=value");
    }

    #[test]
    fn inject_set_param_preserves_fragment() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/search#section".to_string();

        let rules = vec![make_rule("*", vec![set_param("api_key", "sk-123")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/v1/search?api_key=sk-123#section");
    }

    #[test]
    fn inject_set_param_with_query_and_fragment() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/search?q=hello#section".to_string();

        let rules = vec![make_rule("*", vec![set_param("api_key", "sk-123")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert!(path.contains("q=hello"));
        assert!(path.contains("api_key=sk-123"));
        assert!(path.ends_with("#section"));
    }

    #[test]
    fn inject_set_param_second_rule_exact_match_after_mutation() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/messages".to_string();

        let rules = vec![
            make_rule("*", vec![set_param("api_key", "sk-123")]),
            make_rule("/v1/messages", vec![set_header("x-custom", "value")]),
        ];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 2);
        assert!(path.contains("api_key=sk-123"));
        assert_eq!(headers.get("x-custom").unwrap(), "value");
    }

    // ── SetPath (template mode) ────────────────────────────────────────

    fn set_path(template: &str, value: &str) -> Injection {
        Injection::SetPath {
            template: template.to_string(),
            value: value.to_string().into(),
        }
    }

    /// The canonical Telegram case: the agent emits any filler in the token slot
    /// and the gateway repairs it — and the token's `:` must survive un-encoded.
    #[test]
    fn inject_set_path_telegram() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/botPLACEHOLDER/sendMessage".to_string();

        let token = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
        let rules = vec![make_rule("*", vec![set_path("/bot{value}", token)])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, format!("/bot{token}/sendMessage"));
        // The `:` is a valid path char and must NOT be percent-encoded.
        assert!(path.contains(':'));
    }

    /// The agent can even send an empty token slot; the gateway fills it.
    #[test]
    fn inject_set_path_empty_filler() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/bot/sendMessage".to_string();

        let rules = vec![make_rule("*", vec![set_path("/bot{value}", "123:ABC")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/bot123:ABC/sendMessage");
    }

    #[test]
    fn inject_set_path_preserves_query_and_fragment() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/botX/sendMessage?chat_id=5#frag".to_string();

        let rules = vec![make_rule("*", vec![set_path("/bot{value}", "123:ABC")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/bot123:ABC/sendMessage?chat_id=5#frag");
    }

    #[test]
    fn inject_set_path_prefix_mismatch_is_noop() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/v1/other".to_string();

        let rules = vec![make_rule("*", vec![set_path("/bot{value}", "123:ABC")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 0);
        assert_eq!(path, "/v1/other");
    }

    /// A literal suffix after the hole must match (so a template can pin a method).
    #[test]
    fn inject_set_path_literal_suffix_guard() {
        let rules = vec![make_rule(
            "*",
            vec![set_path("/bot{value}/sendMessage", "123:ABC")],
        )];

        let mut matching = "/botX/sendMessage".to_string();
        let mut headers = hyper::HeaderMap::new();
        assert_eq!(apply_injections(&mut headers, &mut matching, &rules), 1);
        assert_eq!(matching, "/bot123:ABC/sendMessage");

        let mut other = "/botX/getUpdates".to_string();
        assert_eq!(
            apply_injections(&mut hyper::HeaderMap::new(), &mut other, &rules),
            0
        );
        assert_eq!(other, "/botX/getUpdates");
    }

    /// A secret containing a path-structural char would reshape the URL — skip.
    #[test]
    fn inject_set_path_unsafe_value_skipped() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/botX/sendMessage".to_string();

        let rules = vec![make_rule("*", vec![set_path("/bot{value}", "12/34")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 0);
        assert_eq!(path, "/botX/sendMessage");
    }

    #[test]
    fn inject_set_path_missing_placeholder_skipped() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/botX/sendMessage".to_string();

        let rules = vec![make_rule("*", vec![set_path("/bot", "123:ABC")])];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 0);
        assert_eq!(path, "/botX/sendMessage");
    }

    // ── ReplacePathRegex (advanced mode) ───────────────────────────────

    fn replace_path_regex(pattern: &str, replacement: &str, value: &str) -> Injection {
        Injection::ReplacePathRegex {
            pattern: pattern.to_string(),
            replacement: replacement.to_string(),
            value: value.to_string().into(),
        }
    }

    #[test]
    fn inject_replace_path_regex_telegram() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/botFAKE/sendMessage".to_string();

        let rules = vec![make_rule(
            "*",
            vec![replace_path_regex(
                r"^/bot[^/]+(/.*)?$",
                "/bot{value}$1",
                "123:ABC",
            )],
        )];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/bot123:ABC/sendMessage");
    }

    /// The capture group may be empty (no trailing path).
    #[test]
    fn inject_replace_path_regex_empty_capture() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/botFAKE".to_string();

        let rules = vec![make_rule(
            "*",
            vec![replace_path_regex(
                r"^/bot[^/]+(/.*)?$",
                "/bot{value}$1",
                "123:ABC",
            )],
        )];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/bot123:ABC");
    }

    #[test]
    fn inject_replace_path_regex_preserves_query() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/botFAKE/sendMessage?chat_id=5".to_string();

        let rules = vec![make_rule(
            "*",
            vec![replace_path_regex(
                r"^/bot[^/]+(/.*)?$",
                "/bot{value}$1",
                "123:ABC",
            )],
        )];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/bot123:ABC/sendMessage?chat_id=5");
    }

    /// Security: a `$1` inside the secret must be inserted literally, never
    /// reinterpreted as a capture reference (the secret is spliced in AFTER
    /// `$N` expansion).
    #[test]
    fn inject_replace_path_regex_dollar_in_secret_is_literal() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/botFAKE".to_string();

        let rules = vec![make_rule(
            "*",
            vec![replace_path_regex(r"^/bot[^/]+$", "/bot{value}", "ab$1cd")],
        )];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/botab$1cd");
    }

    /// Security: a `{value}` that lands inside a captured group must stay literal —
    /// the secret is placed only where the operator wrote `{value}` in the
    /// replacement, never in agent-controlled captured content.
    #[test]
    fn inject_replace_path_regex_value_in_capture_is_literal() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/bot{value}".to_string();

        let rules = vec![make_rule(
            "*",
            vec![replace_path_regex(
                r"^/bot(.+)$",
                "/bot{value}/$1",
                "SECRET",
            )],
        )];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 1);
        assert_eq!(path, "/botSECRET/{value}");
    }

    /// Defense-in-depth: a replacement that would strip the leading `/` (fusing
    /// the path with the host) is skipped rather than emitted.
    #[test]
    fn inject_replace_path_regex_slashless_result_skipped() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/botX".to_string();

        let rules = vec![make_rule(
            "*",
            vec![replace_path_regex(r"^/bot[^/]+$", "bot{value}", "SECRET")],
        )];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 0);
        assert_eq!(path, "/botX");
    }

    #[test]
    fn inject_replace_path_regex_invalid_pattern_skipped() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/botFAKE/sendMessage".to_string();

        let rules = vec![make_rule(
            "*",
            vec![replace_path_regex("[unclosed", "/bot{value}", "123:ABC")],
        )];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 0);
        assert_eq!(path, "/botFAKE/sendMessage");
    }

    #[test]
    fn inject_replace_path_regex_no_match_is_noop() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/other/path".to_string();

        let rules = vec![make_rule(
            "*",
            vec![replace_path_regex(r"^/bot[^/]+$", "/bot{value}", "123:ABC")],
        )];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 0);
        assert_eq!(path, "/other/path");
    }

    #[test]
    fn inject_replace_path_regex_unsafe_value_skipped() {
        let mut headers = hyper::HeaderMap::new();
        let mut path = "/botFAKE".to_string();

        let rules = vec![make_rule(
            "*",
            vec![replace_path_regex(r"^/bot[^/]+$", "/bot{value}", "12#34")],
        )];

        let count = apply_injections(&mut headers, &mut path, &rules);
        assert_eq!(count, 0);
        assert_eq!(path, "/botFAKE");
    }
}

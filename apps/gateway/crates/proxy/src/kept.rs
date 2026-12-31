//! Kept calls, on the proxy's side.
//!
//! A call that needs a person's approval is not held on its agent's
//! connection when it can be kept: the gateway stores it whole, answers the
//! agent at once, and sends it itself when a person approves. The store's
//! side of that is `approval::kept`. This module is what a call is while it
//! waits: what of it is stored and how it is sealed, when two calls are the
//! same call, and what its agent is answered at each point.
//!
//! Sending a kept call is the business of the lane it came in through
//! ([`Door`]): each lane resolves it again from the session's row and runs
//! it through the forward pipeline as [`Entry::Approved`]. What the send
//! came to is recorded here ([`end_send`]), whichever lane sent it.

use std::borrow::Cow;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::time::{Duration, Instant};

use approval::command::{Command, Pass, PassKey};
use approval::hold::Rejection;
use approval::kept::{Claimed, Keep, Kept, KeptState, Outcome, Settled};
use approval::{unix_now, ApprovalStore, PendingApproval};
use common::exec_run::ExecRun;
use common::service_ref::ServiceRef;
use context::ProxyContext;
use crypto::CryptoService;
use http_body_util::{BodyExt as _, Either, Full};
use hyper::body::Bytes;
use hyper::header::{HeaderName, HeaderValue};
use hyper::{HeaderMap, Response, StatusCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tracing::{info, warn};

use crate::connect::Stopped;
use crate::response::{self, ForwardBody};
use crate::{hooks, links};

/// The largest request body kept, and the largest answer body kept.
pub const BODY_MAX: usize = 1024 * 1024;

/// How long a connection that sent a kept call again waits while that call
/// is being sent: its answer is then moments away. Never while it waits for
/// a person, and never for long: a client gives up on a silent connection
/// (one of the AWS clients after 60 seconds, a script often after 10, some
/// libraries after 5) and reads a timeout where it would have read an
/// answer.
pub const SENDING_WAIT: Duration = Duration::from_secs(3);

/// A new call names in this header the call of its session that it
/// replaces: one that waits for a person, or a read whose kept answer it
/// would otherwise get. Read by the gateway and never sent on.
pub const REPLACES_HEADER: &str = "x-onecli-replaces";

/// A call that says `false` in this header is not kept: it waits on its own
/// connection for a person, and its answer comes back on that connection as
/// the service sends it, whatever its size. It is how an agent reads an
/// answer larger than [`BODY_MAX`]. Read by the gateway and never sent on.
pub const KEEP_HEADER: &str = "x-onecli-keep";

/// Whether a request asks not to be kept ([`KEEP_HEADER`]).
#[must_use]
pub fn asks_not_to_be_kept(headers: &HeaderMap) -> bool {
    headers
        .get(KEEP_HEADER)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("false"))
}

/// How often a wait reads the store again when its wake-up could not be
/// subscribed to (the store's subscription failed): it degrades to asking.
const WAKELESS_POLL: Duration = Duration::from_secs(1);

// ── What a kept call is ────────────────────────────────────────────────

/// The door a call came in through, as much of it as sending the call again
/// the same way needs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Door<'a> {
    /// Inside a CONNECT tunnel.
    Tunnel,
    /// A proxy request naming its upstream in the request line.
    Proxy,
    /// The address form. `base` is the start of the address the agent
    /// called, which the answer's own links are rewritten to.
    Address { base: Cow<'a, str> },
}

/// Where a request came in. A lane gives it to the forward pipeline, so a
/// call that has to wait for a person can be kept and sent again that way.
#[derive(Debug, Clone, Copy)]
pub struct Origin<'a> {
    pub door: &'a Door<'a>,
    /// The upstream as the agent named it (`host[:port]`), before any
    /// rewrite a connection asks for.
    pub authority: &'a str,
    /// The service the proxy username named, when it named one.
    pub proxy_user_pin: Option<&'a str>,
    /// The run of a command the proxy username said the calls of its
    /// connection belong to (`inject::ProxyCredential::exec_run`). A call's
    /// own headers outrank it ([`crate::command::of`]).
    pub exec_run: Option<&'a ExecRun>,
}

/// How a request enters the forward pipeline, as far as approvals go.
#[derive(Debug, Clone, Copy)]
pub enum Entry<'a> {
    /// From an agent. If it needs a person's approval and can be kept, it is.
    Agent(Origin<'a>),
    /// A kept call a person approved, sent by the gateway itself.
    Approved(&'a Approved),
}

/// Test-only: how a request off a tunnel to `authority` enters, with no
/// service named by the proxy username.
#[cfg(test)]
pub(crate) fn from_a_tunnel(authority: &str) -> Entry<'_> {
    from_a_tunnel_of(authority, None)
}

/// Test-only: as [`from_a_tunnel`], off a tunnel whose proxy username said
/// the run of a command its calls belong to.
#[cfg(test)]
pub(crate) fn from_a_tunnel_of<'a>(authority: &'a str, exec_run: Option<&'a ExecRun>) -> Entry<'a> {
    static TUNNEL: Door<'static> = Door::Tunnel;
    Entry::Agent(Origin {
        door: &TUNNEL,
        authority,
        proxy_user_pin: None,
        exec_run,
    })
}

/// One header as it is stored: its name and its value's bytes (a value need
/// not be text).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Header {
    pub name: String,
    #[serde(with = "base64_bytes")]
    pub value: Vec<u8>,
}

impl Header {
    /// This header as an answer carries it. `None` for a name or a value
    /// that is not one a header can have, which nothing stored is.
    fn as_http(&self) -> Option<(HeaderName, HeaderValue)> {
        Some((
            HeaderName::from_bytes(self.name.as_bytes()).ok()?,
            HeaderValue::from_bytes(&self.value).ok()?,
        ))
    }
}

/// What a call was decided with: the app connection the rules chose for it
/// and the keys it carries, each at the version of its credential
/// ([`ServiceRef::version`]). A kept call goes out only if it would carry the
/// same ones when it is sent, so a person never approves a call for one
/// account and has it run with another: not with another service, and not
/// with the same one after it was reconnected or its key replaced.
///
/// A call stored before versions were recorded equals none made since, so it
/// is approved again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decided {
    has_injections: bool,
    /// The names in the stored form are from when each was an id alone. An
    /// instance of the build before this one still reads them.
    #[serde(rename = "winning_connection_id")]
    connection: Option<String>,
    /// Sorted, so two readings of the same services are equal.
    #[serde(rename = "injected_secret_ids")]
    keys: Vec<String>,
    /// The connection's limit, for a call its check lets through only on the
    /// word of an earlier one ([`Self::under`]). `None` for every other call:
    /// those are checked anew when they are sent. Read only from the sealed
    /// call and the sealed answer, and no part of [`Self::credential`]: a
    /// limit is no credential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    limit: Option<serde_json::Value>,
}

impl Decided {
    #[must_use]
    pub fn with(
        has_injections: bool,
        connection: Option<&ServiceRef>,
        keys: &[&ServiceRef],
    ) -> Self {
        let named = |service: &ServiceRef| format!("{}@{}", service.id, service.version);
        let mut keys: Vec<String> = keys.iter().map(|key| named(key)).collect();
        keys.sort_unstable();
        Self {
            has_injections,
            connection: connection.map(named),
            keys,
            limit: None,
        }
    }

    /// The same, decided under `limit`. Given only for a call that goes on
    /// from an earlier one and does not say what it reaches
    /// (`RequestScope::relies_on_an_earlier_check`): under another limit its
    /// check proves nothing.
    #[must_use]
    pub fn under(mut self, limit: Option<serde_json::Value>) -> Self {
        self.limit = limit;
        self
    }

    /// Whether a call approved as this may go out as `now`: with the same
    /// services, and under the same limit or none. A limit taken away since
    /// leaves nothing to prove.
    #[must_use]
    pub fn may_go_out_as(&self, now: &Self) -> bool {
        let same_services = self.has_injections == now.has_injections
            && self.connection == now.connection
            && self.keys == now.keys;
        same_services && (now.limit.is_none() || self.limit == now.limit)
    }

    /// One name for the credential the call goes out with.
    ///
    /// Two services of one session never share a name, and neither do two
    /// accounts of one service. So what a person approved for a call with one
    /// (a git read, a command) never covers a call with the other: a session
    /// that holds two GitHub services asks again when the same repository is
    /// read with the other one.
    #[must_use]
    pub fn credential(&self) -> String {
        format!(
            "connection={}/keys={}",
            self.connection.as_deref().unwrap_or(""),
            self.keys.join(","),
        )
    }

    /// [`Self::credential`], or `None` when the call carries none of its
    /// session's.
    #[must_use]
    pub fn service(&self) -> Option<String> {
        (self.connection.is_some() || !self.keys.is_empty()).then(|| self.credential())
    }
}

/// A kept call: everything sending it again needs. It is stored as the
/// agent sent it, before anything is injected, so it never holds a
/// credential of the gateway's. No session token either: the send finds
/// the session by its id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Call {
    pub door: Door<'static>,
    pub scheme: String,
    pub authority: String,
    pub proxy_user_pin: Option<String>,
    pub method: String,
    /// Path and query.
    pub path: String,
    pub headers: Vec<Header>,
    #[serde(with = "base64_bytes")]
    pub body: Vec<u8>,
    pub decided: Decided,
}

/// Request headers that differ between two sends of one call, so they say
/// nothing about whether two calls are the same call: the clock, the
/// client's own name, tracing ids, and what a vendor's client stamps on
/// each attempt.
///
/// An idempotency key is one of them. A client such as Stripe's makes a new
/// one for every run, so with the key counted a command run again would be
/// a new call with a card of its own, and a person who approved both would
/// have the action done twice. Left out, the second run is the kept call:
/// it is sent once, with the key it came with.
const PER_ATTEMPT_HEADERS: &[&str] = &[
    "date",
    "user-agent",
    "traceparent",
    "tracestate",
    "baggage",
    "sentry-trace",
    "x-request-id",
    "x-correlation-id",
    "x-cloud-trace-context",
    "x-amzn-trace-id",
    "b3",
    "x-b3-traceid",
    "x-b3-spanid",
    "x-b3-parentspanid",
    "x-b3-sampled",
    "x-amz-date",
    "amz-sdk-invocation-id",
    "amz-sdk-request",
    // Google's clients: the client's name with an id for each invocation.
    "x-goog-api-client",
    // Microsoft's clients: an id for each request.
    "client-request-id",
    "x-ms-client-request-id",
    // Stripe's clients: how the request before this one went.
    "x-stripe-client-telemetry",
    "idempotency-key",
    "x-idempotency-key",
];

/// Whether a stored header is one a second send of the same call would
/// carry with another value.
fn per_attempt(header: &Header) -> bool {
    PER_ATTEMPT_HEADERS.contains(&header.name.as_str())
        // An AWS signature covers the time it was made at.
        || (header.name == "authorization" && header.value.starts_with(b"AWS4-"))
}

impl Call {
    /// The call an agent's request is, to be kept. `headers` are the
    /// request's own, `body` its whole body.
    #[must_use]
    pub fn of(
        origin: Origin<'_>,
        scheme: &str,
        method: &hyper::Method,
        path: &str,
        headers: &HeaderMap,
        body: Vec<u8>,
        decided: Decided,
    ) -> Self {
        Self {
            door: match origin.door {
                Door::Tunnel => Door::Tunnel,
                Door::Proxy => Door::Proxy,
                Door::Address { base } => Door::Address {
                    base: Cow::Owned(base.to_string()),
                },
            },
            scheme: scheme.to_string(),
            authority: origin.authority.to_string(),
            proxy_user_pin: origin.proxy_user_pin.map(str::to_string),
            method: method.to_string(),
            path: path.to_string(),
            headers: stored_request_headers(headers),
            body,
            decided,
        }
    }

    /// What makes two calls of one session the same call: everything the
    /// call is, less what differs between two sends of it
    /// ([`PER_ATTEMPT_HEADERS`]). Each part is fed with its length, so no
    /// two different calls feed the same bytes.
    #[must_use]
    pub fn fingerprint(&self, session_id: &str) -> String {
        let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
        let mut part = |bytes: &[u8]| {
            digest.update(&(bytes.len() as u64).to_le_bytes());
            digest.update(bytes);
        };
        part(session_id.as_bytes());
        match &self.door {
            Door::Tunnel => part(b"tunnel"),
            Door::Proxy => part(b"proxy"),
            Door::Address { base } => {
                part(b"address");
                part(base.as_bytes());
            }
        }
        part(self.scheme.as_bytes());
        part(self.authority.as_bytes());
        part(&[u8::from(self.proxy_user_pin.is_some())]);
        part(self.proxy_user_pin.as_deref().unwrap_or("").as_bytes());
        part(self.method.as_bytes());
        part(self.path.as_bytes());
        part(&self.body);
        let mut headers: Vec<(&str, &[u8])> = self
            .headers
            .iter()
            .filter(|header| !per_attempt(header))
            .map(|header| (header.name.as_str(), header.value.as_slice()))
            .collect();
        headers.sort_unstable();
        for (name, value) in headers {
            part(name.as_bytes());
            part(value);
        }
        hex::encode(digest.finish())
    }

    /// The request this call is, as a lane takes one: its path, its
    /// headers and its body, with the length the body has.
    pub fn request(&self) -> anyhow::Result<hyper::Request<reqwest::Body>> {
        let mut request = hyper::Request::builder()
            .method(self.method.as_str())
            .uri(self.path.as_str())
            .body(reqwest::Body::from(self.body.clone()))?;
        let headers = request.headers_mut();
        for header in &self.headers {
            headers.append(
                HeaderName::from_bytes(header.name.as_bytes())?,
                HeaderValue::from_bytes(&header.value)?,
            );
        }
        headers.insert(
            hyper::header::CONTENT_LENGTH,
            HeaderValue::from(self.body.len()),
        );
        Ok(request)
    }
}

/// The request headers a kept call is stored with: the ones that go
/// upstream, and the one that names a service for the call. Never the hop's
/// own, so never a proxy credential, and never one the call's `Connection`
/// header lists: that header is the hop's and is not stored, so nothing
/// would take them out again when the call is sent. `accept-encoding` is
/// left out: the answer is kept as the service wrote it, to be read by
/// whoever collects it, so it is asked for plain.
fn stored_request_headers(headers: &HeaderMap) -> Vec<Header> {
    // Read by the gateway itself, whatever the call says of its hop.
    let names_a_service = headers
        .iter()
        .filter(|(name, _)| name.as_str() == crate::connect::SERVICE_ID_HEADER);
    crate::forward::forwarded_headers(headers, goes_upstream_when_sent)
        .chain(names_a_service)
        .map(|(name, value)| Header {
            name: name.as_str().to_string(),
            value: value.as_bytes().to_vec(),
        })
        .collect()
}

/// A request header a kept call carries to its service when it is sent.
fn goes_upstream_when_sent(name: &HeaderName) -> bool {
    crate::forward::is_forwarded_request_header(name) && *name != hyper::header::ACCEPT_ENCODING
}

/// The address form a call came by, for the links of its answer: whoever
/// reads the answer gets them through the gateway, as on the connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddressForm {
    /// The start of the address the agent called.
    pub base: String,
    /// The upstream the call went to.
    pub upstream: String,
}

/// The answer a kept call got: the service's own, or the gateway's refusal
/// when it would not send the call after all.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Answer {
    pub status: u16,
    pub headers: Vec<Header>,
    #[serde(with = "base64_bytes")]
    pub body: Vec<u8>,
    /// `false`: the body was larger than [`BODY_MAX`] and is not kept.
    pub body_kept: bool,
    /// Set when the call came by the address form. The headers are stored
    /// as the service sent them: the address form's own door rewrites them
    /// on its way out, and so does whoever else gives the answer out.
    pub address: Option<AddressForm>,
    /// The gateway wrote this answer itself, when it would not send the
    /// call after all: never the service's. It is given back marked as the
    /// gateway's ([`response::GatewayAnswer`]), so a client that reads no
    /// JSON is told it in its own shape, as on the day it was written.
    #[serde(default)]
    pub own: bool,
    /// The services its call carried, so whose answer this is. `None`: it
    /// was kept before this was recorded, and nobody knows.
    #[serde(default)]
    pub decided: Option<Decided>,
}

impl Answer {
    /// Read the answer to `call` whole, keeping up to [`BODY_MAX`] of its
    /// body. `Err` when the body broke off before its end.
    pub async fn capture<B>(call: &Call, resp: Response<B>) -> Result<Self, B::Error>
    where
        B: hyper::body::Body<Data = Bytes>,
    {
        let (parts, body) = resp.into_parts();
        let own = parts.extensions.get::<response::GatewayAnswer>().is_some();
        let mut body = std::pin::pin!(body);
        let mut kept = Vec::new();
        let mut body_kept = true;
        while let Some(frame) = body.frame().await {
            let Ok(data) = frame?.into_data() else {
                continue; // trailers
            };
            if kept.len() + data.len() > BODY_MAX {
                kept = Vec::new();
                body_kept = false;
                break;
            }
            kept.extend_from_slice(&data);
        }
        Ok(Self {
            status: parts.status.as_u16(),
            headers: stored_answer_headers(call, &parts.headers),
            body: kept,
            body_kept,
            address: match &call.door {
                Door::Address { base } => Some(AddressForm {
                    base: base.to_string(),
                    upstream: call.authority.clone(),
                }),
                Door::Tunnel | Door::Proxy => None,
            },
            own,
            decided: Some(call.decided.clone()),
        })
    }

    /// This answer with its head alone, for an organization that has no
    /// room left for the rest. A service's answer keeps its status: its
    /// agent reads that the call ran and how it was answered, and that the
    /// body was not kept. The gateway's own refusal keeps its status and
    /// the headers that say which refusal it is ([`REFUSAL_HEAD`]), and
    /// stays the gateway's: its agent reads the same refusal in fewer
    /// words, never another one, and never that the call ran.
    ///
    /// A head is a status and a few short headers the gateway wrote, so it
    /// fits in what its call took when it was kept
    /// ([`CALL_ROOM_OVERHEAD`](approval::kept::CALL_ROOM_OVERHEAD)).
    fn head_only(&self) -> Self {
        Self {
            status: self.status,
            headers: self
                .headers
                .iter()
                .filter(|header| self.own && REFUSAL_HEAD.contains(&header.name.as_str()))
                .cloned()
                .collect(),
            body: Vec::new(),
            body_kept: false,
            address: None,
            own: self.own,
            // Without the limit, which can be long: a head has to stay short.
            decided: self.decided.clone().map(|decided| decided.under(None)),
        }
    }

    /// The answer as its agent gets it on the connection: as it was given,
    /// named as this approval's.
    #[must_use]
    pub fn into_response<S>(self, approval_id: &str) -> Response<ForwardBody<S>> {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::BAD_GATEWAY);
        if !self.body_kept {
            if !self.own {
                return response::approval_answer_too_large(approval_id, self.status);
            }
            // The gateway's own refusal, whose words found no room: the
            // status and the code it was refused with, and the headers its
            // head kept, over the ones the short answer names itself with.
            let code = self
                .headers
                .iter()
                .find(|header| header.name == response::ERROR_HEADER)
                .and_then(|header| std::str::from_utf8(&header.value).ok())
                // Every refusal the gateway writes names its error. One
                // that did not is told as what every one of them is.
                .unwrap_or(response::ERROR_APPROVAL_NO_LONGER_VALID);
            let mut resp = response::approved_call_refused(approval_id, status, code);
            for (name, value) in self.headers.iter().filter_map(Header::as_http) {
                resp.headers_mut().insert(name, value);
            }
            return resp;
        }
        let mut resp = Response::new(Either::Left(Full::new(Bytes::from(self.body))));
        *resp.status_mut() = status;
        for (name, value) in self.headers.iter().filter_map(Header::as_http) {
            resp.headers_mut().append(name, value);
        }
        if self.own {
            resp.extensions_mut().insert(response::GatewayAnswer);
        }
        response::about_approval(approval_id, resp)
    }
}

/// What the gateway's own refusal keeps when its organization has no room
/// for its body ([`Answer::head_only`]): the headers that say which refusal
/// it is, how it was decided, and whether and when to try again. Each is a
/// few bytes the gateway wrote.
const REFUSAL_HEAD: [&str; 4] = [
    response::ERROR_HEADER,
    response::DECISION_HEADER,
    response::SHOULD_RETRY_HEADER,
    "retry-after",
];

/// The headers an answer is stored with: all but the ones that describe how
/// its body travelled on the connection it came on, and the approval's own
/// (it is named again when the answer is given). The body is stored whole,
/// so its length is known again when it is given. The answer to a HEAD call
/// keeps its length: it has no body, and the header is the size of what the
/// call asked about.
fn stored_answer_headers(call: &Call, headers: &HeaderMap) -> Vec<Header> {
    let head = call.method.eq_ignore_ascii_case("HEAD");
    headers
        .iter()
        .filter(|(name, _)| {
            if name.as_str() == "content-length" {
                return head;
            }
            !matches!(
                name.as_str(),
                "transfer-encoding"
                    | "connection"
                    | "keep-alive"
                    | "trailer"
                    | response::APPROVAL_ID_HEADER
            )
        })
        .map(|(name, value)| Header {
            name: name.as_str().to_string(),
            value: value.as_bytes().to_vec(),
        })
        .collect()
}

/// Bytes as base64 text in JSON.
mod base64_bytes {
    use base64::Engine as _;
    use serde::{Deserialize as _, Deserializer, Serializer};

    const ENGINE: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&ENGINE.encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        let text = String::deserialize(deserializer)?;
        ENGINE.decode(text).map_err(serde::de::Error::custom)
    }
}

// ── Sealing ────────────────────────────────────────────────────────────

/// Where a kept call's sealed parts belong: its organization, its vault and
/// its approval. A part is sealed for this and opens for nothing else, so a
/// blob copied to another approval's place in the store does not open there.
#[derive(Debug, Clone, Copy)]
pub struct Slot<'a> {
    pub organization_id: &'a str,
    pub workspace_id: &'a str,
    pub approval_id: &'a str,
}

impl<'a> Slot<'a> {
    #[must_use]
    pub fn of(card: &'a PendingApproval) -> Self {
        Self {
            organization_id: &card.organization_id,
            workspace_id: &card.workspace_id,
            approval_id: &card.id,
        }
    }

    #[must_use]
    pub fn of_settled(settled: &'a Settled) -> Self {
        Self {
            organization_id: &settled.organization_id,
            workspace_id: &settled.workspace_id,
            approval_id: &settled.id,
        }
    }

    async fn seal<T: Serialize>(
        &self,
        crypto: &CryptoService,
        cell: crypto::owners::Cell,
        value: &T,
    ) -> anyhow::Result<String> {
        let json = serde_json::to_string(value)?;
        let row = format!("{}:{}", self.workspace_id, self.approval_id);
        crypto
            .encrypt(&json, &cell.owner(self.organization_id, &row))
            .await
    }

    async fn open<T: DeserializeOwned>(
        &self,
        crypto: &CryptoService,
        cell: crypto::owners::Cell,
        sealed: &str,
    ) -> anyhow::Result<T> {
        let row = format!("{}:{}", self.workspace_id, self.approval_id);
        let json = crypto
            .decrypt(sealed, &cell.owner(self.organization_id, &row))
            .await
            .map_err(|_| anyhow::anyhow!("a kept call's sealed part did not open"))?;
        // Never the serde error: it would quote the plain text it choked on.
        serde_json::from_str(json.expose())
            .map_err(|_| anyhow::anyhow!("a kept call's opened part did not parse"))
    }

    pub async fn seal_call(&self, crypto: &CryptoService, call: &Call) -> anyhow::Result<String> {
        self.seal(crypto, crypto::owners::KEPT_CALL, call).await
    }

    pub async fn open_call(&self, crypto: &CryptoService, sealed: &str) -> anyhow::Result<Call> {
        self.open(crypto, crypto::owners::KEPT_CALL, sealed).await
    }

    async fn seal_answer(&self, crypto: &CryptoService, answer: &Answer) -> anyhow::Result<String> {
        self.seal(crypto, crypto::owners::KEPT_ANSWER, answer).await
    }

    async fn open_answer(&self, crypto: &CryptoService, sealed: &str) -> anyhow::Result<Answer> {
        self.open(crypto, crypto::owners::KEPT_ANSWER, sealed).await
    }
}

// ── A kept call a person approved ──────────────────────────────────────

/// How far the send of an approved kept call got. The forward pipeline
/// notes each step as it takes it, so whoever sends the call knows what
/// became of it whatever the pipeline returned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Sent {
    /// Nothing went out: the gateway refused the call itself, or failed
    /// before the send.
    No = 0,
    /// It was handed to the network. What the pipeline returned is the
    /// service's answer, unless a later step says otherwise.
    Yes = 1,
    /// Nothing reached the service: its name did not resolve, the dial was
    /// refused, or the TLS handshake failed. Sending it again is safe.
    NeverReached = 2,
    /// It went out, or may have, and no answer came back. It may have run.
    NoAnswer = 3,
}

/// A kept call a person approved, on its way out: what the forward
/// pipeline needs to let it through without asking again and to close the
/// log row it opened when it was kept, and where the pipeline notes what
/// became of it.
#[derive(Debug)]
pub struct Approved {
    pub approval_id: String,
    pub log_id: String,
    pub triggered_at: String,
    pub approved_by: Option<String>,
    /// The card's title, which the call's result is recorded under.
    pub action: Option<String>,
    /// What the call was approved with.
    pub decided: Decided,
    sent: AtomicU8,
    logged: AtomicBool,
}

impl Approved {
    /// The approval `card` carries once it is marked as sending
    /// ([`mark_sending`]), for its `call`. `None` for a card that is not a
    /// kept call's.
    #[must_use]
    pub fn of(card: &PendingApproval, call: &Call) -> Option<Self> {
        let kept = card.kept.as_ref()?;
        Some(Self {
            approval_id: card.id.clone(),
            log_id: kept.log_id.clone(),
            triggered_at: kept.triggered_at.clone(),
            approved_by: match &kept.state {
                KeptState::Sending { approved_by } => approved_by.clone(),
                KeptState::Waiting => None,
            },
            action: card.summary.as_ref().map(|summary| summary.action.clone()),
            decided: call.decided.clone(),
            sent: AtomicU8::new(Sent::No as u8),
            logged: AtomicBool::new(false),
        })
    }

    /// Run `send`, the gateway's own send of this call. The call has the
    /// log row it opened when it was kept, so its send writes that row and
    /// no other ([`telemetry::core::as_row`]): whatever refuses it on the
    /// way records nothing, and whoever sends it closes its row.
    pub async fn in_its_row<F: std::future::Future>(&self, send: F) -> F::Output {
        telemetry::core::as_row(self.log_id.clone(), send).await
    }

    pub(crate) fn note(&self, sent: Sent) {
        self.sent.store(sent as u8, Ordering::Relaxed);
    }

    /// How far the send got.
    #[must_use]
    pub fn sent(&self) -> Sent {
        match self.sent.load(Ordering::Relaxed) {
            1 => Sent::Yes,
            2 => Sent::NeverReached,
            3 => Sent::NoAnswer,
            _ => Sent::No,
        }
    }

    pub(crate) fn note_logged(&self) {
        self.logged.store(true, Ordering::Relaxed);
    }

    /// Whether the forward pipeline closed the call's log row. When it did
    /// not (it refused the call early, or the send got no answer), whoever
    /// sends the call closes it.
    #[must_use]
    pub fn logged(&self) -> bool {
        self.logged.load(Ordering::Relaxed)
    }
}

// ── Where a kept call stands ───────────────────────────────────────────

/// Where a kept call stands.
#[derive(Debug, Clone, PartialEq)]
pub enum Standing {
    /// Its card is there: it waits for a person, or it is being sent.
    Open(Box<PendingApproval>),
    /// It ended.
    Settled(Box<Settled>),
}

impl Standing {
    /// The session the call is of.
    #[must_use]
    pub fn session_id(&self) -> &str {
        match self {
            Self::Open(card) => &card.session_id,
            Self::Settled(settled) => &settled.session_id,
        }
    }

    /// The word an agent reads for it.
    #[must_use]
    pub fn word(&self) -> &'static str {
        match self {
            Self::Open(card) => card
                .kept
                .as_ref()
                .map_or(KeptState::Waiting.as_str(), |kept| kept.state.as_str()),
            Self::Settled(settled) => settled.outcome.as_str(),
        }
    }

    /// Whether a person approved it and the gateway is sending it now.
    #[must_use]
    pub fn being_sent(&self) -> bool {
        matches!(self, Self::Open(card) if being_sent(card))
    }
}

/// Whether `card` is of a kept call that is being sent.
fn being_sent(card: &PendingApproval) -> bool {
    matches!(
        card.kept.as_ref().map(|kept| &kept.state),
        Some(KeptState::Sending { .. })
    )
}

/// Whether `card` still waits for a person at `now`, after its time ran out.
fn out_of_time(card: &PendingApproval, now: u64) -> bool {
    card.expires_at <= now
        && matches!(
            card.kept.as_ref().map(|kept| &kept.state),
            Some(KeptState::Waiting)
        )
}

/// Where the kept call `id` of this vault stands. `None`: no such call, or
/// its record ran out. A call nobody answered in time reads as ended from
/// the second its time is over, whether or not the sweep has been by.
///
/// `Err`: the store could not be asked. Whoever reads it tells its agent
/// to ask again, and never that the call is not there: the call may wait
/// still.
pub async fn standing(
    store: &dyn ApprovalStore,
    organization_id: &str,
    workspace_id: &str,
    id: &str,
) -> anyhow::Result<Option<Standing>> {
    // The card first: settling removes it and writes the record in one
    // step, so a call that is in neither was never here or is gone.
    if let Some(card) = store.get_kept(organization_id, workspace_id, id).await? {
        let now = unix_now();
        if !out_of_time(&card, now) {
            return Ok(Some(Standing::Open(Box::new(card))));
        }
        // Nobody answered it in time, and the sweep has not been by. No
        // person can answer it any more, so it ends here: nobody is told
        // that it still waits.
        end_if_due(store, organization_id, workspace_id, id, now).await;
        if let Some(card) = store.get_kept(organization_id, workspace_id, id).await? {
            // Somebody else has it this instant. As it stands.
            return Ok(Some(Standing::Open(Box::new(card))));
        }
    }
    Ok(store
        .settled(organization_id, workspace_id, id)
        .await?
        .map(|settled| Standing::Settled(Box::new(settled))))
}

/// Where the call stands once `done` says so, or as it stands when `wait`
/// is over or the gateway is shutting down. `None` and `Err` as
/// [`standing`]'s.
pub async fn standing_when(
    store: &dyn ApprovalStore,
    organization_id: &str,
    workspace_id: &str,
    id: &str,
    wait: Duration,
    done: impl Fn(&Standing) -> bool,
) -> anyhow::Result<Option<Standing>> {
    let deadline = Instant::now() + wait;
    let mut shutdown = shutdown::subscribe();
    loop {
        // Subscribed before the read, so a step between the two still wakes.
        let wake = store
            .subscribe_steps(organization_id, workspace_id, id)
            .await;
        let Some(now) = standing(store, organization_id, workspace_id, id).await? else {
            return Ok(None);
        };
        let left = deadline.saturating_duration_since(Instant::now());
        if done(&now) || left.is_zero() {
            return Ok(Some(now));
        }
        let asked = Instant::now();
        let woke = tokio::select! {
            woke = wake.wait(left) => woke,
            // A wait must not hold a shutdown to its deadline: its caller
            // answers how the call stands, and the agent asks again.
            () = shutdown.wait() => return Ok(Some(now)),
        };
        if !woke && asked.elapsed() < WAKELESS_POLL {
            // No wake-up to wait on: ask again in a moment, not in a spin.
            let left = deadline.saturating_duration_since(Instant::now());
            tokio::time::sleep(WAKELESS_POLL.min(left)).await;
        }
    }
}

/// The answer of a settled call, opened. `None` when it has none, or it
/// does not open. `Err`: the store could not be asked for it, so it may be
/// there to read a moment later.
pub async fn answer_of(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    settled: &Settled,
) -> anyhow::Result<Option<Answer>> {
    let Some(sealed) = store
        .answer(&settled.organization_id, &settled.workspace_id, &settled.id)
        .await?
    else {
        return Ok(None);
    };
    Ok(
        match Slot::of_settled(settled).open_answer(crypto, &sealed).await {
            Ok(answer) => Some(answer),
            Err(error) => {
                warn!(approval_id = %settled.id, %error, "a kept call's answer could not be read");
                None
            }
        },
    )
}

// ── What its agent is answered ─────────────────────────────────────────

/// The page where a person answers this card.
fn approve_page(card: &PendingApproval) -> String {
    links::approve(&card.session_id, &card.workspace_id)
}

/// Whether the card's call is not stored, so its command is the one thing
/// to approve ([`keep_for_command`]).
#[must_use]
pub fn command_only(card: &PendingApproval) -> bool {
    card.kept.as_ref().is_some_and(|kept| kept.command_only)
}

/// What an agent is told while its call has no outcome: it waits for a
/// person, or a person approved it and it is being sent.
fn pending<S>(card: &PendingApproval) -> Response<ForwardBody<S>> {
    let waits = if being_sent(card) {
        response::Waits::ToBeSent
    } else if command_only(card) {
        response::Waits::ForItsCommand
    } else {
        response::Waits::ForAPerson
    };
    response::approval_pending(&card.id, &approve_page(card), card.expires_at, waits)
}

/// What a call gets when its session already has that very call kept:
/// the kept call's outcome, or word that it has none yet. `None`: the
/// session has no such call, so this is a new one.
///
/// Asked of a call that needs approval, and of one that needs none: a rule
/// may have changed since the call was kept, and a call that went out
/// beside its kept twin would run twice. One whose `command` a person
/// approved for this run does not wait on: it ends unsent, and this is a
/// new call ([`crate::command::end_if_approved`]). So is a read whose kept
/// answer came with other services than `decided`, the ones this call
/// carries ([`read_with_others`]).
pub async fn answer_as_kept<S>(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    ctx: &ProxyContext,
    fingerprint: &str,
    decided: &Decided,
    command: Option<&Command>,
) -> Option<Response<ForwardBody<S>>> {
    let (organization_id, workspace_id) = (
        ctx.organization_id.as_deref()?,
        ctx.workspace_id.as_deref()?,
    );
    let id = store
        .same_call(
            organization_id,
            workspace_id,
            ctx.session_id.as_deref()?,
            fingerprint,
        )
        .await?;
    if let Some(command) = command {
        crate::command::end_if_approved(store, ctx, command, &id).await;
    }
    info!(approval_id = %id, "the same call as one already kept");
    same_call_answer(store, crypto, organization_id, workspace_id, &id, decided).await
}

/// What a connection that sent a kept call again gets: its outcome, or word
/// that it has none yet. A call that waits for a person is answered at
/// once: how long a person takes is not a connection's to wait out. One
/// that is being sent is waited on up to [`SENDING_WAIT`]. `None`: the call
/// is gone, so what was sent is a new call.
///
/// A store that cannot say how the kept call stands answers
/// `approval_store_unavailable`: the call is the session's own kept call,
/// so it is not sent beside it as a new one.
async fn same_call_answer<S>(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    organization_id: &str,
    workspace_id: &str,
    id: &str,
    decided: &Decided,
) -> Option<Response<ForwardBody<S>>> {
    let unread = |error: anyhow::Error| {
        warn!(approval_id = %id, error = ?error, "the kept call this one repeats could not be read; request not sent");
        Some(response::approval_store_unavailable())
    };
    // Read before any wait: a wait opens a subscription in the store, and
    // most calls sent again are answered as they stand.
    let first = match standing(store, organization_id, workspace_id, id).await {
        Ok(first) => first?,
        Err(error) => return unread(error),
    };
    let now = if first.being_sent() {
        let sent = standing_when(
            store,
            organization_id,
            workspace_id,
            id,
            SENDING_WAIT,
            |standing| !standing.being_sent(),
        )
        .await;
        match sent {
            Ok(now) => now?,
            Err(error) => return unread(error),
        }
    } else {
        first
    };
    match now {
        Standing::Open(card) => Some(pending(&card)),
        Standing::Settled(settled) => outcome_answer(store, crypto, &settled, decided).await,
    }
}

/// Whether `answer` is what a service told a read that carried other
/// services than `decided`: another account's data, which is no answer to a
/// call that would go out as this one. A session's one service for a host
/// may have been changed for another since the read was approved.
///
/// Only a read's. Asked anew it changes nothing, while a write is never
/// sent beside one that ran, whatever it carries now. And not the gateway's
/// own refusal: that the services changed may be the very thing it says.
fn read_with_others(settled: &Settled, answer: &Answer, decided: &Decided) -> bool {
    is_read(&settled.host, &settled.method, &settled.path)
        && !answer.own
        && answer.decided.as_ref() != Some(decided)
}

/// How a settled call is answered on a connection, which is its agent
/// reading how it ended ([`told`]). `None`: it has no answer for a call
/// that carries `decided`, and what was sent is a new call.
async fn outcome_answer<S>(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    settled: &Settled,
    decided: &Decided,
) -> Option<Response<ForwardBody<S>>> {
    Some(match settled.outcome {
        // Its command was approved while this send of it was on its way
        // in. Nothing was sent for it, and this send is the run that
        // approval is for.
        Outcome::CommandApproved => return None,
        Outcome::Denied => {
            told(store, settled).await;
            response::manual_approval_denied(&settled.id, Rejection::Declined)
        }
        Outcome::Expired => {
            told(store, settled).await;
            response::manual_approval_denied(&settled.id, Rejection::Expired)
        }
        Outcome::Cancelled => response::approval_cancelled(&settled.id),
        Outcome::Unknown => {
            told(store, settled).await;
            response::approval_result_unknown(&settled.id)
        }
        Outcome::Answered => match answer_of(store, crypto, settled).await {
            Ok(Some(answer)) if read_with_others(settled, &answer, decided) => {
                // Dropped first: while it is there it is what the same call
                // finds, so the new call could not be kept.
                if store.collect(settled).await {
                    info!(approval_id = %settled.id, "a kept answer came with other services than this call carries; it is a new call");
                    return None;
                }
                warn!(approval_id = %settled.id, "a kept answer that came with other services was not dropped; request not sent");
                response::approval_store_unavailable()
            }
            Ok(answer) => {
                answer_told(store, settled, answer.as_ref()).await;
                match answer {
                    Some(answer) => answer.into_response(&settled.id),
                    None => response::approval_result_unknown(&settled.id),
                }
            }
            // The answer may be there. Its agent asks again, and is not
            // told that nobody knows what its call did.
            Err(error) => {
                warn!(approval_id = %settled.id, error = ?error, "a kept call's answer could not be asked for");
                response::approval_store_unavailable()
            }
        },
    })
}

/// Its agent has read how `settled` ended. An outcome that is told once is
/// collected: the same call sent after that is a new call. One that is
/// read again ([`Settled::read_again`]) stays as it is.
pub async fn told(store: &dyn ApprovalStore, settled: &Settled) {
    if !settled.read_again {
        store.collect(settled).await;
    }
}

/// The answer of a call that was sent and answered, for its agent to read
/// ([`told`]). `None`: the answer cannot be read, so its agent reads that
/// the result is unknown. That is told once whatever the answer was: an
/// answer nobody can read is not one to read again.
///
/// `Err`: the store could not be asked for the answer. Nothing was told:
/// its agent asks again.
pub async fn read_answer(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    settled: &Settled,
) -> anyhow::Result<Option<Answer>> {
    let answer = answer_of(store, crypto, settled).await?;
    answer_told(store, settled, answer.as_ref()).await;
    Ok(answer)
}

/// Its agent was given `answer`, or was told that it cannot be read
/// ([`read_answer`]).
async fn answer_told(store: &dyn ApprovalStore, settled: &Settled, answer: Option<&Answer>) {
    if answer.is_some() {
        told(store, settled).await;
    } else {
        store.collect(settled).await;
    }
}

/// Keep `call` under `card`, and answer its agent: it waits (with its id
/// and the link), it is a call the session already has, or the session or
/// its vault has too many waiting. `on_kept` runs once the card is visible:
/// the caller records its pending row there.
///
/// `None`: the call is not kept, because its organization has no room left
/// in the store for it. The caller stops it for its command instead
/// ([`keep_for_command`]), or holds it on its connection, as it does a call
/// that cannot be kept.
pub async fn keep<S>(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    card: &PendingApproval,
    call: &Call,
    on_kept: impl FnOnce(),
) -> Option<Response<ForwardBody<S>>> {
    let sealed = match Slot::of(card).seal_call(crypto, call).await {
        Ok(sealed) => sealed,
        Err(error) => {
            warn!(approval_id = %card.id, %error, "a call could not be sealed to be kept");
            return Some(response::approval_store_unavailable());
        }
    };
    store_card(store, crypto, card, &sealed, &call.decided, on_kept).await
}

/// Stop a call that is not kept for its command: `card`
/// ([`command_only`]) is stored with no call behind it, and its agent is
/// answered as [`keep`] answers. A person approves the command or denies
/// the card, and the command run again sends the call: nothing here can.
/// `decided` is what the call carries.
///
/// `None`: the store has no room for even the card, and the caller holds
/// the call on its connection.
pub async fn keep_for_command<S>(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    card: &PendingApproval,
    decided: &Decided,
    on_kept: impl FnOnce(),
) -> Option<Response<ForwardBody<S>>> {
    store_card(store, crypto, card, NO_CALL, decided, on_kept).await
}

/// What is stored as the call of a card that has none
/// ([`keep_for_command`]).
const NO_CALL: &str = "";

/// Store `card` with its `sealed` call, and answer its agent ([`keep`]).
async fn store_card<S>(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    card: &PendingApproval,
    sealed: &str,
    decided: &Decided,
    on_kept: impl FnOnce(),
) -> Option<Response<ForwardBody<S>>> {
    Some(match store.keep(card, sealed).await {
        Ok(Keep::Stored) => {
            approval::webhook::notify_pending(card);
            on_kept();
            pending(card)
        }
        Ok(Keep::NoRoom) => {
            info!(approval_id = %card.id, org_id = %card.organization_id, command_only = command_only(card), "no room left in the store for a call's card");
            return None;
        }
        // The session already has this call. A kept call's twin got there
        // first, between the look and the keep. A call that is not kept is
        // only ever found here.
        Ok(Keep::Same(id)) => same_call_answer(
            store,
            crypto,
            &card.organization_id,
            &card.workspace_id,
            &id,
            decided,
        )
        .await
        .unwrap_or_else(response::approval_store_unavailable),
        Ok(Keep::Full) => {
            info!(approval_id = %card.id, "as many kept calls wait as may; this one is refused");
            response::too_many_pending_approvals(&approve_page(card))
        }
        Err(error) => {
            warn!(approval_id = %card.id, error = ?error, "a call could not be kept");
            response::approval_store_unavailable()
        }
    })
}

// ── How a kept call ends ───────────────────────────────────────────────

/// Take the right to settle a kept call that waits for a person: the call
/// in this caller's hands, which nobody else writes while its claim lasts.
/// `None`: it is not there, or somebody else has it. A call found left
/// mid-send (whoever was sending it is gone) is settled here as result
/// unknown, and is `None` too: it may have run, so nobody sends it again.
pub async fn claim_waiting(
    store: &dyn ApprovalStore,
    organization_id: &str,
    workspace_id: &str,
    id: &str,
) -> Option<Claimed> {
    let claimed = store.claim(organization_id, workspace_id, id).await?;
    match claimed.card.kept.as_ref().map(|kept| &kept.state) {
        Some(KeptState::Waiting) => Some(claimed),
        Some(KeptState::Sending { approved_by }) => {
            warn!(approval_id = %claimed.card.id, "a kept call was left mid-send; its result is unknown");
            if settle(store, &claimed, Outcome::Unknown, None).await {
                close_row_approved(&claimed.card, StatusCode::BAD_GATEWAY, approved_by.clone());
            }
            None
        }
        None => None,
    }
}

/// End the kept call `id` when it is due at `now`: nobody answered it in
/// time, or whoever was sending it is gone (the claim settles that one). A
/// call that still has time is left to wait, and one that somebody else
/// has is left to them.
///
/// The sweep ends calls here, and so does [`standing`] for a call it reads
/// before the sweep has been by.
pub async fn end_if_due(
    store: &dyn ApprovalStore,
    organization_id: &str,
    workspace_id: &str,
    id: &str,
    now: u64,
) {
    let Some(claimed) = claim_waiting(store, organization_id, workspace_id, id).await else {
        return;
    };
    if claimed.card.expires_at > now {
        // It waits again since it was named as due (an approval that sent
        // nothing gave it back), and still has time.
        if let Err(error) = store.release(&claimed).await {
            warn!(approval_id = %id, error = ?error, "a kept call could not be given back to wait");
        }
        return;
    }
    refuse(store, &claimed, Rejection::Expired, None).await;
}

/// Record how the kept call in this caller's hands ended, with its sealed
/// answer when it has one. `false`: nothing was written (the claim ran out,
/// so the call is no longer this caller's, or the store failed).
pub async fn settle(
    store: &dyn ApprovalStore,
    claimed: &Claimed,
    outcome: Outcome,
    sealed_answer: Option<&str>,
) -> bool {
    let Some(settled) = Settled::of(&claimed.card, outcome, unix_now()) else {
        return false;
    };
    record(store, claimed, &settled, sealed_answer).await
}

/// Settle `claimed` in `store` and emit `approval.resolved` once when written.
async fn settle_in_store(
    store: &dyn ApprovalStore,
    claimed: &Claimed,
    settled: &Settled,
    sealed_answer: Option<&str>,
) -> anyhow::Result<bool> {
    let wrote = store.settle(claimed, settled, sealed_answer).await?;
    if wrote {
        approval::webhook::notify_resolved(
            &claimed.card.id,
            &claimed.card.workspace_id,
            approval::webhook::ResolvedOutcome::from_kept_outcome(settled.outcome),
        );
    }
    Ok(wrote)
}

/// Write `settled` as how the call in this caller's hands ended. `false`:
/// nothing was written.
async fn record(
    store: &dyn ApprovalStore,
    claimed: &Claimed,
    settled: &Settled,
    sealed_answer: Option<&str>,
) -> bool {
    match settle_in_store(store, claimed, settled, sealed_answer).await {
        Ok(wrote) => wrote,
        Err(error) => {
            warn!(approval_id = %claimed.card.id, error = ?error, "a kept call's outcome could not be recorded");
            false
        }
    }
}

/// Whether a call only reads: a `GET` or a `HEAD`
/// ([`approval::kept::is_read`]), unless it is one of the few that run code
/// or change data ([`policy_engine::read_that_acts`]). `path` may carry a
/// query string.
///
/// The one judgment of it: an answered read is read again
/// ([`read_again`]), and a command approved on a read may only read
/// (`crate::command::reads`).
#[must_use]
pub fn is_read(host: &str, method: &str, path: &str) -> bool {
    approval::kept::is_read(method) && !policy_engine::read_that_acts(host, path)
}

/// Whether the same call sent again reads `answer` every time, for as long
/// as it is kept ([`Settled::read_again`]): a read ([`is_read`]) that its
/// service answered, whole, with no error.
///
/// Not an error (400 and up): the agent sends the call again to try again,
/// and must not get the old failure. Not the gateway's own refusal, for the
/// same reason: what refused it may have changed. Not an answer kept
/// without its body: sent again, with a word not to keep it, the call must
/// reach its service and bring the body back.
fn read_again(card: &PendingApproval, answer: &Answer) -> bool {
    is_read(&card.host, &card.method, &card.path)
        && !answer.own
        && answer.body_kept
        && answer.status < 400
}

/// Record that a claimed kept call was sent and answered. An answer that
/// cannot be sealed is not lost silently: the call is recorded as sent with
/// its result unknown.
///
/// An answer takes room of its organization's, as the call did: the
/// service's, and the gateway's own refusal when it would not send the call
/// after all (most are short, one that lists a session's services is as
/// long as the list). With none left it is kept by its head alone
/// ([`Answer::head_only`]).
pub async fn settle_answered(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    claimed: &Claimed,
    answer: &Answer,
) -> bool {
    let card = &claimed.card;
    let slot = Slot::of(card);
    let head;
    let (kept, sealed) = match slot.seal_answer(crypto, answer).await {
        Ok(sealed) => {
            let has_room = store
                .take_room(&card.organization_id, sealed.len() as u64)
                .await;
            if has_room {
                (answer, Ok(sealed))
            } else {
                info!(approval_id = %card.id, org_id = %card.organization_id, own = answer.own, "no room left to keep an answer; only its head is kept");
                head = answer.head_only();
                (&head, slot.seal_answer(crypto, &head).await)
            }
        }
        Err(error) => (answer, Err(error)),
    };
    match sealed {
        Ok(sealed) => {
            let Some(settled) = Settled::of(card, Outcome::Answered, unix_now()) else {
                return false;
            };
            let settled = Settled {
                read_again: read_again(card, kept),
                ..settled
            };
            record(store, claimed, &settled, Some(&sealed)).await
        }
        Err(error) => {
            warn!(approval_id = %card.id, %error, "a kept call's answer could not be sealed");
            settle(store, claimed, Outcome::Unknown, None).await
        }
    }
}

/// Close the request log row a kept call opened, when it ends anywhere but
/// in the forward pipeline: denied, out of time, refused before it was sent,
/// or sent with no answer.
fn close_row(
    card: &PendingApproval,
    status: StatusCode,
    decision: impl FnOnce(String, &Kept) -> telemetry::core::RequestDecision,
) {
    let Some(kept) = card.kept.as_ref() else {
        return;
    };
    let ctx = context::ProxyContext::without_token(
        &card.organization_id,
        &card.workspace_id,
        &card.session_id,
        &card.session_name,
        None,
    );
    let waited_ms = unix_now()
        .saturating_sub(card.created_at)
        .saturating_mul(1000);
    crate::forward::emit_approval_telemetry(
        hooks::request_meta(
            &ctx,
            &card.host,
            &card.method,
            &card.path,
            status.as_u16(),
            u32::try_from(waited_ms).unwrap_or(u32::MAX),
        ),
        decision(card.id.clone(), kept),
        None,
        Some(kept.log_id.clone()),
        None,
    );
}

/// The row of a call that was approved and sent, closed with the `status`
/// its agent is given.
fn close_row_approved(card: &PendingApproval, status: StatusCode, approved_by: Option<String>) {
    close_row(card, status, |approval_id, kept| {
        telemetry::core::RequestDecision::ApprovalApproved {
            approval_id,
            triggered_at: kept.triggered_at.clone(),
            resolved_at: hooks::iso_now(),
            approved_by,
        }
    });
}

/// The row of a call that was not sent, closed with why (`reason`) and who
/// decided it, when a person did.
fn close_row_refused(
    card: &PendingApproval,
    status: StatusCode,
    reason: &str,
    decided_by: Option<String>,
) {
    close_row(card, status, |approval_id, kept| {
        telemetry::core::RequestDecision::ApprovalDenied {
            approval_id,
            reason: reason.to_string(),
            triggered_at: kept.triggered_at.clone(),
            resolved_at: hooks::iso_now(),
            approved_by: decided_by,
        }
    });
}

/// The row of a call its agent took back, closed as cancelled with the
/// status its pending row has: nothing was sent, so no answer came.
///
/// A cancel that comes right after its call still finds the row, as every
/// close here does. In the gateway that kept the call the close is queued
/// behind the row's own insert. In another gateway it has a queue of its
/// own, and a close that is written first waits there for its row.
fn close_row_cancelled(card: &PendingApproval) {
    close_row(card, StatusCode::ACCEPTED, |approval_id, kept| {
        telemetry::core::RequestDecision::ApprovalCancelled {
            approval_id,
            triggered_at: kept.triggered_at.clone(),
            resolved_at: hooks::iso_now(),
        }
    });
}

/// A person denied a kept call, or nobody answered it in time: nothing is
/// sent. `card` is claimed. `false`: somebody else settled it.
pub async fn refuse(
    store: &dyn ApprovalStore,
    claimed: &Claimed,
    rejection: Rejection,
    decided_by: Option<String>,
) -> bool {
    let outcome = match rejection {
        Rejection::Declined => Outcome::Denied,
        Rejection::Expired => Outcome::Expired,
    };
    if !settle(store, claimed, outcome, None).await {
        return false;
    }
    close_row_refused(
        &claimed.card,
        StatusCode::FORBIDDEN,
        rejection.telemetry_reason(),
        decided_by,
    );
    true
}

/// A person approved the whole command of the kept call `claimed`, which
/// waits (`crate::command`): the call ends unsent, and `pass` is stored
/// for the command's next run, in one step of the store
/// ([`CommandPasses::approve_kept_command`](approval::command::CommandPasses)).
/// Its agent runs the command again.
///
/// `Ok(false)`: somebody else settled the call, and nothing was stored.
/// `Err`: nothing was stored, and the call is still `claimed`'s.
///
/// Its log row closes as [`end_for_command`]'s does.
pub async fn approve_command(
    store: &dyn ApprovalStore,
    claimed: &Claimed,
    key: &PassKey,
    pass: &Pass,
) -> anyhow::Result<bool> {
    let Some(settled) = Settled::of(&claimed.card, Outcome::CommandApproved, unix_now()) else {
        return Ok(false);
    };
    if !store
        .approve_kept_command(claimed, &settled, key, pass)
        .await?
    {
        return Ok(false);
    }
    approval::webhook::notify_resolved(
        &claimed.card.id,
        &claimed.card.workspace_id,
        approval::webhook::ResolvedOutcome::from_kept_outcome(settled.outcome),
    );
    close_row_approved(
        &claimed.card,
        StatusCode::ACCEPTED,
        pass.approved_by.clone(),
    );
    Ok(true)
}

/// A person approved the whole command a kept call belongs to, on another
/// call of it ([`approve_command`]): this one is never sent either, and
/// its agent runs the command again. `claimed` is the call, waiting.
/// `false`: somebody else settled it.
///
/// Its log row closes as approved by that person, with the status its
/// pending row has: nothing was sent, so no answer came.
pub async fn end_for_command(
    store: &dyn ApprovalStore,
    claimed: &Claimed,
    approved_by: Option<String>,
) -> bool {
    if !settle(store, claimed, Outcome::CommandApproved, None).await {
        return false;
    }
    close_row_approved(&claimed.card, StatusCode::ACCEPTED, approved_by);
    true
}

// ── Sending an approved call ───────────────────────────────────────────

/// Why the rules or the services of an approved call no longer let it out,
/// as its log row says it. The word a held request's row carries for the
/// same thing.
const NO_LONGER_ALLOWED: &str = "no_longer_allowed";

/// A person approved a claimed call: its card says it is being sent, and by
/// whom. The call as it now stands, to send it with.
pub async fn mark_sending(
    store: &dyn ApprovalStore,
    mut claimed: Claimed,
    approved_by: Option<String>,
) -> anyhow::Result<Claimed> {
    if let Some(kept) = claimed.card.kept.as_mut() {
        kept.state = KeptState::Sending { approved_by };
        kept.unreachable = false;
    }
    store.put_claimed(&claimed).await?;
    Ok(claimed)
}

/// Give a claimed call back to wait for a person, after an approval that
/// sent nothing: its service could not be reached, or the gateway failed
/// before it sent anything. Its card says so, and approving again tries
/// again. Its log row stays open.
pub async fn wait_again(store: &dyn ApprovalStore, claimed: &Claimed) {
    let mut waiting = claimed.clone();
    if let Some(kept) = waiting.card.kept.as_mut() {
        kept.state = KeptState::Waiting;
        kept.unreachable = true;
    }
    match store.release(&waiting).await {
        Ok(()) => approval::webhook::notify_pending(&waiting.card),
        // It stays claimed and marked as sending. Whoever finds it when the
        // claim runs out reads it as sent, which errs on the safe side.
        Err(error) => {
            warn!(approval_id = %claimed.card.id, error = ?error, "a kept call could not be given back to wait");
        }
    }
}

/// Record what the send of an approved call came to. `answer` is what its
/// lane gave back, read whole, or why it gave none. `claimed` is the call in
/// its sender's hands, marked as sending.
pub async fn end_send(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    claimed: &Claimed,
    approved: &Approved,
    answer: anyhow::Result<Answer>,
) {
    let card = &claimed.card;
    let approval_id = card.id.as_str();
    match (approved.sent(), answer) {
        // Nothing went out, and nothing says it never should: the call
        // waits again.
        (Sent::NeverReached, _) => {
            warn!(
                approval_id,
                "an approved call could not reach its service; it waits again"
            );
            wait_again(store, claimed).await;
        }
        (Sent::No, Err(error)) => {
            warn!(approval_id, error = %format_args!("{error:#}"), "an approved call failed before it was sent; it waits again");
            wait_again(store, claimed).await;
        }
        // The gateway refused it now, with the answer its agent gets.
        (Sent::No, Ok(answer)) => {
            info!(
                approval_id,
                status = answer.status,
                "an approved call was refused when it was to be sent"
            );
            settle_refused(store, crypto, claimed, &answer, NO_LONGER_ALLOWED, approved).await;
        }
        // It went out and was answered.
        (Sent::Yes, Ok(answer)) => {
            info!(
                approval_id,
                status = answer.status,
                "an approved call was sent and answered"
            );
            if settle_answered(store, crypto, claimed, &answer).await && !approved.logged() {
                close_row_approved(card, status_of(&answer), approved.approved_by.clone());
            }
        }
        // It went out, or may have, and what came of it is not known.
        (Sent::NoAnswer, answer) | (Sent::Yes, answer @ Err(_)) => {
            warn!(
                approval_id,
                "an approved call was sent and got no answer; its result is unknown"
            );
            if settle(store, claimed, Outcome::Unknown, None).await && !approved.logged() {
                let status = answer.as_ref().map_or(StatusCode::BAD_GATEWAY, status_of);
                close_row_approved(card, status, approved.approved_by.clone());
            }
        }
    }
}

/// A person approved a call whose session is over or paused by now: it is
/// not sent, and its agent is answered as one whose held request met the
/// same end.
pub async fn end_stopped(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    claimed: &Claimed,
    call: &Call,
    approved: &Approved,
    why: Stopped,
) {
    info!(approval_id = %claimed.card.id, reason = why.reason(), "an approved call is not sent: its session stopped");
    let refusal: Response<hooks::ForwardResponseBody> = response::session_stopped(why);
    match Answer::capture(call, refusal).await {
        Ok(answer) => {
            settle_refused(store, crypto, claimed, &answer, why.reason(), approved).await;
        }
        // The refusal is the gateway's own and is whole already. Should it
        // ever not read, nothing was sent either way.
        Err(_) => wait_again(store, claimed).await,
    }
}

/// Record that a claimed, approved call was refused when it was to be sent:
/// `answer` is the refusal its agent gets, `reason` what its log row says.
async fn settle_refused(
    store: &dyn ApprovalStore,
    crypto: &CryptoService,
    claimed: &Claimed,
    answer: &Answer,
    reason: &str,
    approved: &Approved,
) {
    // A refusal the pipeline made after it took the approval is on the row
    // already.
    if settle_answered(store, crypto, claimed, answer).await && !approved.logged() {
        close_row_refused(
            &claimed.card,
            status_of(answer),
            reason,
            approved.approved_by.clone(),
        );
    }
}

/// An answer's status, for its log row.
fn status_of(answer: &Answer) -> StatusCode {
    StatusCode::from_u16(answer.status).unwrap_or(StatusCode::BAD_GATEWAY)
}

/// What a cancel of a kept call found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cancel {
    /// It waited, and this cancelled it. Nothing was sent.
    Now,
    /// It was cancelled before, or its answer was dropped before.
    Already,
    /// It was sent and answered, and the same call could still read that
    /// answer ([`Settled::read_again`]). No longer: sent again, it is a new
    /// call.
    Dropped,
    /// No such call of this session: never was, another session's, or its
    /// record ran out.
    NotFound,
    /// It is being sent, or it ended another way: the same call sent again
    /// is told how. A cancel never reads as "nothing was sent" for a call
    /// that may have been.
    Conflict,
    /// It waits still: its cancel could not be written, in the audit log
    /// or in the store.
    Unrecorded,
    /// Its answer is read again still: the drop could not be written.
    Undropped,
    /// Whether it waits, or how it ended, could not be read: the store did
    /// not answer. Nothing was changed.
    Unread,
}

/// The longest a cancel waits for its record to be written.
///
/// A cancel holds the call's claim while it is recorded, and for that long
/// a person's approval of the call is turned away. So the record ends soon:
/// a row is one insert. It also ends inside the time the API gives the
/// gateway to answer a cancel (ten seconds).
///
/// It is no guard against a cancel held up past its claim, by its record or
/// by the store: that cancel no longer holds the call, and the store writes
/// nothing for it ([`approval::kept::Claimed`]).
const CANCEL_RECORD_MAX: Duration = Duration::from_secs(5);

/// Withdraw the waiting kept call `id` of `session_id`: its agent cancelled
/// it, or sent a call that replaces it. Nothing is sent.
///
/// The one place a kept call is cancelled, so the one place its cancel is
/// recorded: an audit row, written while the call is claimed and before it
/// reads as cancelled. With no row in time ([`CANCEL_RECORD_MAX`]) there is
/// no cancel, and the call waits on.
///
/// Of an answered call that is read again, it drops the answer instead:
/// its agent wants the read sent anew, and the next such call asks a
/// person again. That writes no row. It changes what this session's own
/// next call reads, as reading an outcome that is told once does, and
/// nothing a person sees or decided.
pub async fn cancel(
    store: &dyn ApprovalStore,
    pool: &sqlx::PgPool,
    organization_id: &str,
    workspace_id: &str,
    session_id: &str,
    id: &str,
) -> Cancel {
    let now = match standing(store, organization_id, workspace_id, id).await {
        Ok(Some(now)) => now,
        Ok(None) => return Cancel::NotFound,
        Err(error) => {
            warn!(approval_id = %id, error = ?error, "a kept call could not be read to be cancelled");
            return Cancel::Unread;
        }
    };
    if now.session_id() != session_id {
        return Cancel::NotFound;
    }
    match now {
        Standing::Settled(settled) if settled.outcome == Outcome::Cancelled => Cancel::Already,
        Standing::Settled(settled) if settled.read_again => {
            if settled.collected {
                return Cancel::Already;
            }
            if store.collect(&settled).await {
                Cancel::Dropped
            } else {
                Cancel::Undropped
            }
        }
        Standing::Settled(_) => Cancel::Conflict,
        Standing::Open(_) => {
            // Read before the claim is asked for, so the record ends inside
            // the claim however long the store took to give it.
            let record_by = tokio::time::Instant::now() + CANCEL_RECORD_MAX;
            let Some(claimed) = claim_waiting(store, organization_id, workspace_id, id).await
            else {
                return Cancel::Conflict;
            };
            let recorded = tokio::time::timeout_at(
                record_by,
                db::record_kept_call_cancelled(pool, organization_id, workspace_id, session_id, id),
            )
            .await
            // A row that comes later than this may still be written. The
            // call waits on, and its agent's next cancel is recorded again.
            .unwrap_or_else(|_| Err(anyhow::anyhow!("not written within {CANCEL_RECORD_MAX:?}")));
            if let Err(error) = recorded {
                warn!(approval_id = %id, error = %format_args!("{error:#}"), "the cancel of a kept call could not be recorded; the call waits on");
                if let Err(error) = store.release(&claimed).await {
                    // It waits again when its claim runs out.
                    warn!(approval_id = %id, error = ?error, "a kept call could not be given back to wait");
                }
                return Cancel::Unrecorded;
            }
            let Some(cancelled) = Settled::of(&claimed.card, Outcome::Cancelled, unix_now()) else {
                return Cancel::Conflict;
            };
            match settle_in_store(store, &claimed, &cancelled, None).await {
                Ok(true) => {}
                // Only as the call's holder still: a cancel held up past
                // its claim ends nothing, whatever became of the call
                // meanwhile.
                Ok(false) => return Cancel::Conflict,
                // It waits again when its claim runs out, and its agent's
                // next cancel is recorded again.
                Err(error) => {
                    warn!(approval_id = %id, error = ?error, "the cancel of a kept call could not be written; the call waits on");
                    return Cancel::Unrecorded;
                }
            }
            close_row_cancelled(&claimed.card);
            Cancel::Now
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use approval::kept::KEEP_SECS;
    use response::test_support::{body_json, TestBody};

    fn crypto() -> CryptoService {
        CryptoService::from_base64_key("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=").expect("key")
    }

    fn connection(id: &str) -> ServiceRef {
        ServiceRef::app_connection(id)
    }

    fn key(id: &str) -> ServiceRef {
        ServiceRef::secret(id)
    }

    #[test]
    fn a_credential_is_its_connection_and_its_keys_in_one_order() {
        let of = |connection: Option<&ServiceRef>, keys: &[&ServiceRef]| {
            Decided::with(true, connection, keys).credential()
        };
        let (c1, k1, k2) = (connection("c1"), key("k1"), key("k2"));
        assert_eq!(of(Some(&c1.clone().at(2)), &[]), "connection=c1@2/keys=");
        assert_eq!(of(None, &[&k2, &k1]), of(None, &[&k1, &k2]));
        assert_ne!(of(None, &[&k1]), of(None, &[]));
        assert_ne!(of(Some(&c1), &[&k1]), of(Some(&c1), &[]));
        assert_ne!(of(None, &[&key("c1")]), of(Some(&c1), &[]));
    }

    /// The id stays when a person reconnects an app or gives a key a new
    /// value, and what it stands for may not.
    #[test]
    fn one_service_with_another_credential_is_decided_apart() {
        for (what, before, after) in [
            (
                "an app reconnected",
                Decided::with(true, Some(&connection("c1")), &[]),
                Decided::with(true, Some(&connection("c1").at(1)), &[]),
            ),
            (
                "a key replaced",
                Decided::with(true, None, &[&key("k1").at(1)]),
                Decided::with(true, None, &[&key("k1").at(2)]),
            ),
        ] {
            assert_ne!(before, after, "{what}");
            assert_ne!(before.service(), after.service(), "{what}");
        }
    }

    /// A call an instance of the build before kept reads back, as decided
    /// with no credential of now: it is approved again, never sent unasked
    /// and never unreadable.
    #[test]
    fn a_call_kept_before_versions_is_decided_apart() {
        let old: Decided = serde_json::from_value(serde_json::json!({
            "has_injections": true,
            "winning_connection_id": "c1",
            "injected_secret_ids": [],
        }))
        .expect("the stored form of the build before");
        assert_ne!(old, Decided::with(true, Some(&connection("c1")), &[]));
    }

    /// A limit binds the approval of a call that relies on an earlier check,
    /// and never says which credential the call carries.
    #[test]
    fn a_call_decided_under_a_limit_goes_out_under_it_or_under_none() {
        let limit = |folder: &str| Some(serde_json::json!({ "folders": [folder] }));
        let free = Decided::with(true, Some(&connection("c1")), &[]);
        let a = free.clone().under(limit("/a"));
        let b = free.clone().under(limit("/b"));
        let reconnected = Decided::with(true, Some(&connection("c1").at(1)), &[]);
        for (what, approved, now, goes) in [
            ("no limit", &free, &free, true),
            ("the same limit", &a, &a.clone(), true),
            ("another limit", &a, &b, false),
            ("a limit set since", &free, &a, false),
            ("a limit taken away since", &a, &free, true),
            ("another credential", &a, &reconnected, false),
            (
                "another credential, the same limit",
                &a,
                &reconnected.clone().under(limit("/a")),
                false,
            ),
        ] {
            assert_eq!(approved.may_go_out_as(now), goes, "{what}");
        }
        assert_ne!(a, b);
        assert_eq!(a.credential(), free.credential());
        assert_eq!(a.service(), free.service());
    }

    /// With no limit the stored form is the one of the build before. A call
    /// that build kept opens, and is asked about again only under a limit.
    #[test]
    fn a_call_kept_before_limits_were_recorded_opens() {
        let free = Decided::with(true, Some(&connection("c1")), &[]);
        let stored = serde_json::json!({
            "has_injections": true,
            "winning_connection_id": free.connection,
            "injected_secret_ids": [],
        });
        assert_eq!(serde_json::to_value(&free).unwrap(), stored);
        let old: Decided = serde_json::from_value(stored).expect("the stored form");
        assert!(old.may_go_out_as(&free));
        let limited = free.under(Some(serde_json::json!({ "folders": ["/a"] })));
        assert!(!old.may_go_out_as(&limited));
        // What this build stores with a limit reads back the same.
        let again: Decided =
            serde_json::from_value(serde_json::to_value(&limited).unwrap()).unwrap();
        assert_eq!(again, limited);
    }

    /// A call that carries no credential of its session has no service:
    /// nothing a person could approve a command for.
    #[test]
    fn only_a_call_with_a_credential_has_a_service() {
        for carries in [
            Decided::with(true, Some(&connection("c1")), &[]),
            Decided::with(true, None, &[&key("k1")]),
        ] {
            assert_eq!(carries.service(), Some(carries.credential()));
        }
        assert_eq!(Decided::with(true, None, &[]).service(), None);
        assert_eq!(Decided::with(false, None, &[]).service(), None);
    }

    fn call(headers: &[(&str, &str)], body: &[u8]) -> Call {
        call_with(&hyper::Method::POST, headers, body)
    }

    /// A call that only reads: nothing in its body.
    fn read(method: &hyper::Method) -> Call {
        call_with(method, &[], b"")
    }

    fn call_with(method: &hyper::Method, headers: &[(&str, &str)], body: &[u8]) -> Call {
        let mut map = HeaderMap::new();
        for (name, value) in headers {
            map.append(
                HeaderName::from_bytes(name.as_bytes()).unwrap(),
                HeaderValue::from_str(value).unwrap(),
            );
        }
        Call::of(
            Origin {
                door: &Door::Tunnel,
                authority: "api.example.com",
                proxy_user_pin: None,
                exec_run: None,
            },
            "https",
            method,
            "/v1/things?x=1",
            &map,
            body.to_vec(),
            carried(),
        )
    }

    /// What the calls of these tests carry.
    fn carried() -> Decided {
        Decided::with(true, Some(&connection("conn-1")), &[])
    }

    fn card(id: &str, call: &Call) -> PendingApproval {
        let now = unix_now();
        PendingApproval {
            id: id.to_string(),
            organization_id: "org".to_string(),
            workspace_id: "ws".to_string(),
            session_id: "s1".to_string(),
            session_name: "Session".to_string(),
            method: call.method.clone(),
            scheme: call.scheme.clone(),
            host: call.authority.clone(),
            path: call.path.clone(),
            headers: Default::default(),
            body_preview: None,
            summary: None,
            raw_body: None,
            app: None,
            batch: None,
            rule_id: None,
            always_allow_tool: None,
            kept: Some(Kept {
                fingerprint: call.fingerprint("s1"),
                state: KeptState::Waiting,
                log_id: format!("log-{id}"),
                triggered_at: "2026-01-01T00:00:00Z".to_string(),
                unreachable: false,
                command_only: false,
            }),
            command: None,
            created_at: now,
            expires_at: now + KEEP_SECS,
        }
    }

    #[test]
    fn two_sends_of_one_call_are_the_same_call() {
        let first = call(
            &[
                ("content-type", "application/json"),
                ("user-agent", "aws-cli/2.33.27"),
                ("x-amz-date", "20261222T100000Z"),
                ("amz-sdk-invocation-id", "one"),
                (
                    "authorization",
                    "AWS4-HMAC-SHA256 Credential=x/20261222/us-east-1/s3/aws4_request",
                ),
            ],
            b"{}",
        );
        let again = call(
            &[
                ("x-amz-date", "20261222T100500Z"),
                ("amz-sdk-invocation-id", "two"),
                (
                    "authorization",
                    "AWS4-HMAC-SHA256 Credential=x/20261222/us-east-1/s3/aws4_request, Signature=9",
                ),
                ("user-agent", "aws-cli/2.33.28"),
                ("content-type", "application/json"),
            ],
            b"{}",
        );
        assert_eq!(first.fingerprint("s1"), again.fingerprint("s1"));
    }

    /// What two runs of one command differ by, as Stripe's, Google's and
    /// Microsoft's clients send it. Run again, the command is the kept call
    /// and not a second card: a person who approved two would have the
    /// customer made twice, each under a key of its own.
    #[test]
    fn a_command_run_again_is_the_same_call_whatever_its_client_stamps_on_a_run() {
        let run = |stamps: &[(&str, &str)]| {
            let mut headers = vec![
                ("content-type", "application/x-www-form-urlencoded"),
                ("authorization", "Bearer sk_test_agent"),
                ("stripe-version", "2026-11-17"),
            ];
            headers.extend_from_slice(stamps);
            call(&headers, b"name=Live+Check").fingerprint("s1")
        };
        let first = run(&[
            ("idempotency-key", "00000000-0000-4000-8000-000000000001"),
            ("x-stripe-client-telemetry", "{\"last_request_metrics\":{}}"),
            (
                "x-goog-api-client",
                "gl-python/3.12.3 gccl/3.18.2 gccl-invocation-id/f8d121d6",
            ),
            ("x-ms-client-request-id", "one"),
            ("client-request-id", "one"),
            ("x-idempotency-key", "one"),
        ]);
        let again = run(&[
            (
                "idempotency-key",
                "stripe-node-retry-00000000-0000-4000-8000-000000000002",
            ),
            (
                "x-goog-api-client",
                "gl-python/3.12.3 gccl/3.18.2 gccl-invocation-id/d64714ff",
            ),
            ("x-ms-client-request-id", "two"),
            ("client-request-id", "two"),
            ("x-idempotency-key", "two"),
        ]);
        assert_eq!(first, again);
        assert_eq!(first, run(&[]));
        // What the call asks for is still part of it.
        assert_ne!(first, run(&[("stripe-account", "acct_other")]));
    }

    #[test]
    fn a_changed_call_is_another_call() {
        let base = call(&[("content-type", "application/json")], b"{\"a\":1}");
        let fingerprint = base.fingerprint("s1");
        // Another session's identical call is its own.
        assert_ne!(fingerprint, base.fingerprint("s2"));
        let changed_body = call(&[("content-type", "application/json")], b"{\"a\":2}");
        assert_ne!(fingerprint, changed_body.fingerprint("s1"));
        let changed_header = call(&[("content-type", "text/plain")], b"{\"a\":1}");
        assert_ne!(fingerprint, changed_header.fingerprint("s1"));
        // The agent's own credential is part of the call.
        let other_key = call(
            &[
                ("content-type", "application/json"),
                ("authorization", "Bearer other"),
            ],
            b"{\"a\":1}",
        );
        assert_ne!(fingerprint, other_key.fingerprint("s1"));
        let mut other_path = base.clone();
        other_path.path = "/v1/things?x=2".to_string();
        assert_ne!(fingerprint, other_path.fingerprint("s1"));
        let mut pinned = base.clone();
        pinned.proxy_user_pin = Some("svc".to_string());
        assert_ne!(fingerprint, pinned.fingerprint("s1"));
        // A part that moved from one field to the next is another call.
        let mut shifted = base;
        shifted.method = "POS".to_string();
        shifted.path = "T/v1/things?x=1".to_string();
        assert_ne!(fingerprint, shifted.fingerprint("s1"));
    }

    #[test]
    fn a_call_is_stored_without_the_hops_own_headers() {
        let stored = call(
            &[
                ("proxy-authorization", "Basic c2VjcmV0"),
                ("connection", "keep-alive"),
                ("accept-encoding", "gzip"),
                ("host", "api.example.com"),
                ("x-onecli-batch", "b1"),
                ("x-onecli-replaces", "old"),
                ("x-onecli-service-id", "svc-1"),
                ("content-type", "application/json"),
            ],
            b"{}",
        );
        let names: Vec<&str> = stored.headers.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, vec!["content-type", "x-onecli-service-id"]);
    }

    /// A header a call's `Connection` header lists is for the hop: the live
    /// path takes it out before the service. A kept call is stored without
    /// its `Connection` header, so it is stored without what that lists
    /// too, or the call would carry it to the service when it is sent. The
    /// header that names a service is the gateway's own to read, and stays.
    #[test]
    fn a_call_is_stored_without_the_headers_its_connection_header_lists() {
        let stored = call(
            &[
                ("connection", "X-Hop-Secret, keep-alive"),
                ("connection", "x-onecli-service-id"),
                ("x-hop-secret", "for-the-proxy-only"),
                ("x-onecli-service-id", "svc-1"),
                ("x-request-id", "r1"),
            ],
            b"{}",
        );
        let names: Vec<&str> = stored.headers.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, vec!["x-request-id", "x-onecli-service-id"]);

        let request = stored.request().expect("a request");
        assert!(!request.headers().contains_key("x-hop-secret"));
        assert_eq!(request.headers()["x-request-id"], "r1");
        assert_eq!(request.headers()["x-onecli-service-id"], "svc-1");

        // The same call sent again is still the kept one: what is not
        // stored is not what tells two calls apart.
        let plain = call(
            &[("x-onecli-service-id", "svc-1"), ("x-request-id", "r1")],
            b"{}",
        );
        assert_eq!(stored.fingerprint("s1"), plain.fingerprint("s1"));
    }

    #[test]
    fn a_stored_call_is_the_request_it_was() {
        let stored = call(&[("content-type", "application/json")], b"{\"a\":1}");
        let request = stored.request().expect("a request");
        assert_eq!(request.method(), hyper::Method::POST);
        assert_eq!(
            request.uri().path_and_query().map(|pq| pq.as_str()),
            Some("/v1/things?x=1")
        );
        assert_eq!(request.headers()["content-type"], "application/json");
        assert_eq!(request.headers()["content-length"], "7");
    }

    #[tokio::test]
    async fn a_sealed_call_opens_only_as_its_own_approval() {
        let crypto = crypto();
        let stored = call(&[("content-type", "application/json")], b"\x00\xffbody");
        let slot = Slot {
            organization_id: "org",
            workspace_id: "ws",
            approval_id: "a1",
        };
        let sealed = slot.seal_call(&crypto, &stored).await.expect("seals");
        assert!(!sealed.contains("api.example.com"));
        assert_eq!(
            slot.open_call(&crypto, &sealed).await.expect("opens"),
            stored
        );
        for other in [
            Slot {
                approval_id: "a2",
                ..slot
            },
            Slot {
                workspace_id: "other",
                ..slot
            },
            Slot {
                organization_id: "other",
                ..slot
            },
        ] {
            assert!(other.open_call(&crypto, &sealed).await.is_err());
        }
        // A call never opens as an answer.
        assert!(slot.open_answer(&crypto, &sealed).await.is_err());
    }

    fn answered(status: u16, body: Vec<u8>) -> Response<Full<Bytes>> {
        let mut resp = Response::new(Full::new(Bytes::from(body)));
        *resp.status_mut() = StatusCode::from_u16(status).unwrap();
        resp.headers_mut()
            .insert("content-type", HeaderValue::from_static("application/json"));
        resp.headers_mut()
            .insert("content-length", HeaderValue::from_static("999"));
        resp
    }

    #[tokio::test]
    async fn an_answer_is_given_back_as_it_was_named_as_the_approvals() {
        let answer = Answer::capture(&call(&[], b""), answered(201, b"{\"ok\":true}".to_vec()))
            .await
            .expect("captured");
        assert!(answer.body_kept);
        let resp: Response<TestBody> = answer.into_response("a1");
        assert_eq!(resp.status(), 201);
        assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], "a1");
        assert_eq!(resp.headers()["content-type"], "application/json");
        // The length is the stored body's, not the one it travelled with.
        assert!(resp.headers().get("content-length").is_none());
        // The service's answer is never passed off as the gateway's own.
        assert!(resp.extensions().get::<response::GatewayAnswer>().is_none());
        assert_eq!(body_json(resp).await, serde_json::json!({ "ok": true }));
    }

    #[tokio::test]
    async fn the_answer_to_a_head_call_keeps_the_length_it_names() {
        let mut resp = answered(200, Vec::new());
        resp.headers_mut()
            .insert("content-length", HeaderValue::from_static("12345"));
        let head = Call {
            method: "HEAD".to_string(),
            ..call(&[], b"")
        };
        let answer = Answer::capture(&head, resp).await.expect("captured");
        assert!(answer.headers.contains(&Header {
            name: "content-length".to_string(),
            value: b"12345".to_vec(),
        }));
        let resp: Response<TestBody> = answer.into_response("a1");
        // The size of what was asked about, not of the body, which is empty.
        assert_eq!(resp.headers()["content-length"], "12345");
        let Either::Left(body) = resp.into_body() else {
            panic!("expected a buffered body");
        };
        let body = body.collect().await.expect("collect").to_bytes();
        assert!(body.is_empty());

        // Any other call's length is its stored body's.
        let get = Call {
            method: "GET".to_string(),
            ..call(&[], b"")
        };
        let answer = Answer::capture(&get, answered(200, b"{}".to_vec()))
            .await
            .expect("captured");
        assert!(answer
            .headers
            .iter()
            .all(|header| header.name != "content-length"));
    }

    #[tokio::test]
    async fn an_answer_over_the_cap_keeps_its_status_only() {
        let answer = Answer::capture(&call(&[], b""), answered(200, vec![b'x'; BODY_MAX + 1]))
            .await
            .expect("captured");
        assert!(!answer.body_kept);
        assert!(answer.body.is_empty());
        let resp: Response<TestBody> = answer.into_response("a1");
        // Never a status a client sends again by itself: the call ran.
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(resp.headers()["x-should-retry"], "false");
        let body = body_json(resp).await;
        assert_eq!(body["error"], response::ERROR_APPROVAL_ANSWER_TOO_LARGE);
        assert_eq!(body["status"], 200);
    }

    #[tokio::test]
    async fn a_kept_call_answers_pending_with_its_id_and_link_and_is_stored_sealed() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let first = card("a1", &stored);
        let mut recorded = false;
        let resp: Response<TestBody> = keep(&*store, &crypto, &first, &stored, || recorded = true)
            .await
            .expect("its organization has room");
        assert!(recorded);
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(resp.headers()[response::DECISION_HEADER], "needs_approval");
        assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], "a1");
        let body = body_json(resp).await;
        assert_eq!(body["error"], response::ERROR_APPROVAL_PENDING);
        assert_eq!(body["approval_id"], "a1");
        assert!(body["url"].as_str().unwrap().ends_with("/approve/ws/s1"));
        assert!(body["message"]
            .as_str()
            .unwrap()
            .ends_with(body["url"].as_str().unwrap()));

        // What was stored opens as the call.
        let sealed = store.kept_call("org", "ws", "a1").await.expect("kept");
        assert_eq!(
            Slot::of(&first).open_call(&crypto, &sealed).await.unwrap(),
            stored
        );
    }

    /// How long a person takes is not a connection's to wait out: a client
    /// gives up on a silent connection and reads a timeout, not an answer.
    #[tokio::test]
    async fn the_same_call_again_is_answered_at_once_while_a_person_has_not_answered() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let first = card("a1", &stored);
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &first, &stored, || {}).await;

        let asked = Instant::now();
        let resp: Response<TestBody> =
            same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried())
                .await
                .expect("an answer");
        assert!(asked.elapsed() < Duration::from_secs(1), "it waited");
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], "a1");
        let body = body_json(resp).await;
        assert_eq!(body["error"], response::ERROR_APPROVAL_PENDING);
        assert!(body["message"]
            .as_str()
            .unwrap()
            .starts_with("A person must approve this call"));
    }

    /// A call a person approved is moments from its answer: the same call
    /// sent again then waits for it, and is told the truth if it must go
    /// without.
    #[tokio::test]
    async fn the_same_call_again_waits_for_a_call_that_is_being_sent() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let first = card("a1", &stored);
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &first, &stored, || {}).await;
        let claimed = claim_waiting(&*store, "org", "ws", "a1")
            .await
            .expect("claimed");
        let sending = mark_sending(&*store, claimed, Some("u1".to_string()))
            .await
            .expect("marked");

        // Told with no outcome, it reads as approved, not as waiting for one.
        let told: Response<TestBody> = pending(&sending.card);
        assert_eq!(told.headers()[response::APPROVAL_ID_HEADER], "a1");
        let told = body_json(told).await;
        assert_eq!(told["error"], response::ERROR_APPROVAL_PENDING);
        assert!(told["message"]
            .as_str()
            .unwrap()
            .starts_with("Your person approved this call"));

        let again = {
            let (store, crypto) = (std::sync::Arc::clone(&store), self::crypto());
            tokio::spawn(async move {
                let answer: Option<Response<TestBody>> =
                    same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried()).await;
                answer
            })
        };
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!again.is_finished(), "it did not wait for the send");
        let answer = Answer::capture(&stored, answered(200, b"{\"sent\":1}".to_vec()))
            .await
            .unwrap();
        assert!(settle_answered(&*store, &crypto, &sending, &answer).await);
        let resp = tokio::time::timeout(SENDING_WAIT, again)
            .await
            .expect("woken by the answer")
            .unwrap()
            .expect("an answer");
        assert_eq!(resp.status(), 200);
        assert_eq!(body_json(resp).await, serde_json::json!({ "sent": 1 }));
    }

    /// An agent that only sends its call again is still told that its
    /// person said no, or that nobody answered: once. After that the same
    /// call is a new call, for a person to answer afresh.
    #[tokio::test]
    async fn a_denied_or_expired_call_is_told_once_then_it_is_a_new_call() {
        for (rejection, reason) in [
            (Rejection::Declined, "declined"),
            (Rejection::Expired, "expired"),
        ] {
            let store = approval::in_memory();
            let crypto = crypto();
            let stored = call(&[], b"{}");
            let first = card("a1", &stored);
            let _: Option<Response<TestBody>> =
                keep(&*store, &crypto, &first, &stored, || {}).await;
            let claimed = claim_waiting(&*store, "org", "ws", "a1")
                .await
                .expect("claimed");
            assert!(refuse(&*store, &claimed, rejection, Some("u1".to_string())).await);

            let fingerprint = stored.fingerprint("s1");
            assert_eq!(
                store
                    .same_call("org", "ws", "s1", &fingerprint)
                    .await
                    .as_deref(),
                Some("a1"),
                "{reason}"
            );
            let resp: Response<TestBody> =
                same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried())
                    .await
                    .expect("an answer");
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            let body = body_json(resp).await;
            assert_eq!(body["error"], "manual_approval_denied");
            assert_eq!(body["reason"], reason);
            assert_eq!(body["approval_id"], "a1");
            // Told: sent again, it is a new call.
            assert!(
                store
                    .same_call("org", "ws", "s1", &fingerprint)
                    .await
                    .is_none(),
                "{reason}"
            );
        }
    }

    /// A call nobody answered in time has ended from the second its time is
    /// over: no person can answer it any more. Its agent's next send is told
    /// so, whether or not the sweep has been by.
    #[tokio::test]
    async fn a_call_out_of_time_reads_as_ended_before_the_sweep_has_been_by() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let mut first = card("a1", &stored);
        first.expires_at = unix_now() - 1;
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &first, &stored, || {}).await;

        let resp: Response<TestBody> =
            same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried())
                .await
                .expect("an answer");
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let body = body_json(resp).await;
        assert_eq!(body["error"], "manual_approval_denied");
        assert_eq!(body["reason"], "expired");
        assert_eq!(body["approval_id"], "a1");
        // It ended in the store, as the sweep would have ended it.
        match standing(&*store, "org", "ws", "a1")
            .await
            .expect("the store answers")
        {
            Some(Standing::Settled(settled)) => assert_eq!(settled.outcome, Outcome::Expired),
            other => panic!("the call has not ended: {other:?}"),
        }
        // And nobody takes it after that.
        assert!(claim_waiting(&*store, "org", "ws", "a1").await.is_none());
    }

    /// A person approved it in its last second. Its time running out while
    /// it is sent ends nothing: what the send comes to is its outcome.
    #[tokio::test]
    async fn a_call_being_sent_is_not_ended_by_its_time_running_out() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let mut first = card("a1", &stored);
        first.expires_at = unix_now() - 1;
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &first, &stored, || {}).await;
        let claimed = claim_waiting(&*store, "org", "ws", "a1")
            .await
            .expect("claimed");
        mark_sending(&*store, claimed, Some("user-1".to_string()))
            .await
            .expect("marked");

        assert_eq!(
            kept_now(&*store, "a1").await.state,
            KeptState::Sending {
                approved_by: Some("user-1".to_string())
            }
        );
    }

    #[tokio::test]
    async fn an_answered_call_is_replayed_once_then_it_is_a_new_call() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let first = card("a1", &stored);
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &first, &stored, || {}).await;
        let claimed = claim_waiting(&*store, "org", "ws", "a1")
            .await
            .expect("claimed");
        let answer = Answer::capture(&stored, answered(200, b"{\"sent\":1}".to_vec()))
            .await
            .unwrap();
        assert!(settle_answered(&*store, &crypto, &claimed, &answer).await);

        let fingerprint = stored.fingerprint("s1");
        assert_eq!(
            store
                .same_call("org", "ws", "s1", &fingerprint)
                .await
                .as_deref(),
            Some("a1")
        );
        let resp: Response<TestBody> =
            same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried())
                .await
                .expect("an answer");
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], "a1");
        assert_eq!(body_json(resp).await, serde_json::json!({ "sent": 1 }));
        // Collected: sent again, it is a new call.
        assert!(store
            .same_call("org", "ws", "s1", &fingerprint)
            .await
            .is_none());
    }

    /// Keep `stored` as the call `id`, and settle it as sent and answered
    /// with `answer`, as its send does. How it then stands.
    async fn kept_and_answered(
        store: &dyn ApprovalStore,
        crypto: &CryptoService,
        id: &str,
        stored: &Call,
        answer: &Answer,
    ) -> Settled {
        let _: Option<Response<TestBody>> =
            keep(store, crypto, &card(id, stored), stored, || {}).await;
        let claimed = claim_waiting(store, "org", "ws", id)
            .await
            .expect("claimed");
        assert!(settle_answered(store, crypto, &claimed, answer).await);
        store
            .settled("org", "ws", id)
            .await
            .expect("the store answers")
            .expect("settled")
    }

    /// A tool that makes one call after another, each needing approval, is
    /// run again after each approval. A read it made before is answered
    /// again from what was kept, every time, so the run gets past it: on a
    /// connection, and after its agent read the answer by its id.
    #[tokio::test]
    async fn an_answered_read_is_read_again_for_as_long_as_it_is_kept() {
        for method in [hyper::Method::GET, hyper::Method::HEAD] {
            let store = approval::in_memory();
            let crypto = crypto();
            let stored = read(&method);
            let answer = Answer::capture(&stored, answered(200, b"{\"sent\":1}".to_vec()))
                .await
                .unwrap();
            let settled = kept_and_answered(&*store, &crypto, "a1", &stored, &answer).await;
            assert!(settled.read_again, "{method}");

            let fingerprint = stored.fingerprint("s1");
            for _ in 0..3 {
                let resp: Response<TestBody> =
                    same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried())
                        .await
                        .expect("an answer");
                assert_eq!(resp.status(), 200, "{method}");
                assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], "a1");
                assert_eq!(body_json(resp).await, serde_json::json!({ "sent": 1 }));
                assert_eq!(
                    read_answer(&*store, &crypto, &settled)
                        .await
                        .expect("the store answers")
                        .as_ref(),
                    Some(&answer),
                    "{method}"
                );
            }
            assert_eq!(
                store
                    .same_call("org", "ws", "s1", &fingerprint)
                    .await
                    .as_deref(),
                Some("a1"),
                "{method}"
            );
            assert!(
                !store
                    .settled("org", "ws", "a1")
                    .await
                    .expect("the store answers")
                    .expect("kept")
                    .collected
            );
        }
    }

    /// A session's one service for a host may be changed for another while
    /// a read's answer is kept. What the first account was told is no answer
    /// for the second: the read is a new call, and the old answer is dropped
    /// so that the new call can be kept. An error it was told is the first
    /// account's too, and so is an answer whose services nobody recorded.
    #[tokio::test]
    async fn a_read_answered_with_other_services_is_a_new_call() {
        let get = read(&hyper::Method::GET);
        let good = Answer::capture(&get, answered(200, b"{\"login\":\"a\"}".to_vec()))
            .await
            .unwrap();
        let missing = Answer::capture(&get, answered(404, b"{}".to_vec()))
            .await
            .unwrap();
        let unrecorded = Answer {
            decided: None,
            ..good.clone()
        };
        let account_b = Decided::with(true, Some(&connection("conn-2")), &[]);
        let reconnected = Decided::with(true, Some(&connection("conn-1").at(1)), &[]);
        let a_key = Decided::with(true, None, &[&key("key-1")]);
        for (what, answer, now) in [
            ("another connection", &good, &account_b),
            ("the same connection, reconnected", &good, &reconnected),
            ("a key", &good, &a_key),
            ("another connection, after an error", &missing, &account_b),
            ("services nobody recorded", &unrecorded, &carried()),
        ] {
            let store = approval::in_memory();
            let crypto = crypto();
            kept_and_answered(&*store, &crypto, "a1", &get, answer).await;

            let told: Option<Response<TestBody>> =
                same_call_answer(&*store, &crypto, "org", "ws", "a1", now).await;
            assert!(told.is_none(), "{what}");
            assert_eq!(
                store
                    .same_call("org", "ws", "s1", &get.fingerprint("s1"))
                    .await,
                None,
                "{what}"
            );
            let with_these = Call {
                decided: now.clone(),
                ..get.clone()
            };
            let mut stored = false;
            let resp: Response<TestBody> = keep(
                &*store,
                &crypto,
                &card("a2", &with_these),
                &with_these,
                || {
                    stored = true;
                },
            )
            .await
            .expect("there is room");
            assert!(stored, "{what}");
            assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], "a2", "{what}");
        }
    }

    /// A write that ran is never sent again because its session's services
    /// changed: its outcome is told, once. So is the gateway's own refusal
    /// of a read, which may say that very change.
    #[tokio::test]
    async fn a_write_and_a_refusal_are_told_whatever_the_services_are_now() {
        let post = call(&[], b"{}");
        let get = read(&hyper::Method::GET);
        let ran = Answer::capture(&post, answered(201, b"{\"sent\":1}".to_vec()))
            .await
            .unwrap();
        let refusal: Response<hooks::ForwardResponseBody> = response::rate_limited(1, "minute", 37);
        let refused = Answer::capture(&get, refusal).await.unwrap();
        let reconnected = Decided::with(true, Some(&connection("conn-1").at(1)), &[]);
        for (what, stored, answer, status) in [
            ("a write", &post, &ran, 201),
            ("a refusal", &get, &refused, 429),
        ] {
            let store = approval::in_memory();
            let crypto = crypto();
            kept_and_answered(&*store, &crypto, "a1", stored, answer).await;
            let resp: Response<TestBody> =
                same_call_answer(&*store, &crypto, "org", "ws", "a1", &reconnected)
                    .await
                    .expect(what);
            assert_eq!(resp.status(), status, "{what}");
            assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], "a1", "{what}");
        }
    }

    /// Only a read's own good answer is read again. A write may be two
    /// things its agent wants done. A failure is sent again to try again.
    /// What refused a call here may have changed. And an answer without its
    /// body is no answer to get twice. Each is told once, and the same call
    /// sent after that is a new call.
    #[tokio::test]
    async fn every_other_answer_is_told_once() {
        let get = read(&hyper::Method::GET);
        let post = call(&[], b"{}");
        let service = |status| answered(status, b"{}".to_vec());
        let refused: Response<hooks::ForwardResponseBody> = response::rate_limited(1, "minute", 37);
        for (what, stored, answer) in [
            (
                "a write",
                &post,
                Answer::capture(&post, service(200)).await.unwrap(),
            ),
            (
                "a read that was not found",
                &get,
                Answer::capture(&get, service(404)).await.unwrap(),
            ),
            (
                "a read its service failed",
                &get,
                Answer::capture(&get, service(500)).await.unwrap(),
            ),
            (
                "a read the gateway refused",
                &get,
                Answer::capture(&get, refused).await.unwrap(),
            ),
            (
                "a read too large to keep",
                &get,
                Answer::capture(&get, answered(200, vec![b'a'; BODY_MAX + 1]))
                    .await
                    .unwrap(),
            ),
        ] {
            let store = approval::in_memory();
            let crypto = crypto();
            let settled = kept_and_answered(&*store, &crypto, "a1", stored, &answer).await;
            assert!(!settled.read_again, "{what}");

            let told: Option<Response<TestBody>> =
                same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried()).await;
            assert!(told.is_some(), "{what}");
            assert!(
                store
                    .same_call("org", "ws", "s1", &stored.fingerprint("s1"))
                    .await
                    .is_none(),
                "{what}"
            );
        }
    }

    #[tokio::test]
    async fn a_read_is_read_again_only_when_its_answer_is_no_error() {
        let get = read(&hyper::Method::GET);
        for (status, want) in [
            (200, true),
            (204, true),
            (206, true),
            (302, true),
            (304, true),
            (399, true),
            (400, false),
            (401, false),
            (429, false),
            (503, false),
        ] {
            let answer = Answer::capture(&get, answered(status, Vec::new()))
                .await
                .unwrap();
            assert_eq!(
                read_again(&card("a1", &get), &answer),
                want,
                "status {status}"
            );
            let post = read(&hyper::Method::POST);
            assert!(!read_again(&card("a1", &post), &answer), "status {status}");
        }
    }

    /// A `GET` that runs code or changes data is no read: sent again, it
    /// must run again, with a person asked again.
    #[tokio::test]
    async fn a_get_that_acts_is_not_read_again() {
        let get = read(&hyper::Method::GET);
        let answer = Answer::capture(&get, answered(200, Vec::new()))
            .await
            .unwrap();
        let acting = PendingApproval {
            host: "ec2.us-east-1.amazonaws.com:443".to_string(),
            path: "/?Action=TerminateInstances&InstanceId.1=i-1".to_string(),
            ..card("a1", &get)
        };
        assert!(!read_again(&acting, &answer));
        let reading = PendingApproval {
            host: "acme.s3.us-east-1.amazonaws.com:443".to_string(),
            path: "/q4.csv".to_string(),
            ..card("a1", &get)
        };
        assert!(read_again(&reading, &answer));
    }

    /// A read's answer kept by its head alone, for want of room, is told
    /// once: there is no body to get again.
    #[tokio::test]
    async fn a_read_kept_without_its_body_for_want_of_room_is_told_once() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = read(&hyper::Method::GET);
        let _: Option<Response<TestBody>> =
            keep(&*store, &crypto, &card("a1", &stored), &stored, || {}).await;
        let claimed = claim_waiting(&*store, "org", "ws", "a1")
            .await
            .expect("claimed");
        fill_room(&*store, "org").await;
        let answer = Answer::capture(&stored, answered(200, b"{\"sent\":1}".to_vec()))
            .await
            .unwrap();
        assert!(settle_answered(&*store, &crypto, &claimed, &answer).await);

        let settled = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("settled");
        assert!(!settled.read_again);
        let resp: Response<TestBody> =
            same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried())
                .await
                .expect("an answer");
        assert_eq!(
            body_json(resp).await["error"],
            response::ERROR_APPROVAL_ANSWER_TOO_LARGE
        );
        assert!(store
            .same_call("org", "ws", "s1", &stored.fingerprint("s1"))
            .await
            .is_none());
    }

    /// An answer that cannot be read is not one to read again: its agent
    /// reads that the result is unknown, once.
    #[tokio::test]
    async fn a_read_whose_kept_answer_cannot_be_read_is_told_once() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = read(&hyper::Method::GET);
        let _: Option<Response<TestBody>> =
            keep(&*store, &crypto, &card("a1", &stored), &stored, || {}).await;
        let claimed = claim_waiting(&*store, "org", "ws", "a1")
            .await
            .expect("claimed");
        let settled = Settled {
            read_again: true,
            ..Settled::of(&claimed.card, Outcome::Answered, unix_now()).expect("a kept card")
        };
        assert!(store
            .settle(&claimed, &settled, Some("not a sealed answer"))
            .await
            .unwrap());

        let resp: Response<TestBody> =
            same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried())
                .await
                .expect("an answer");
        assert_eq!(
            body_json(resp).await["error"],
            response::ERROR_APPROVAL_RESULT_UNKNOWN
        );
        assert!(store
            .same_call("org", "ws", "s1", &stored.fingerprint("s1"))
            .await
            .is_none());
    }

    /// Its agent wants the read sent anew: a cancel drops the kept answer,
    /// and the same call sent after that is a new call. It needs no record,
    /// so it needs no database. A call that was sent and is told once is
    /// never cancelled: a cancel would read as nothing having been sent.
    #[tokio::test]
    async fn a_cancel_drops_the_kept_answer_of_a_read_and_of_nothing_else() {
        let store = approval::in_memory();
        let crypto = crypto();
        let pool = no_database();
        let get = read(&hyper::Method::GET);
        let post = call(&[], b"{}");
        let good = |stored| Answer::capture(stored, answered(200, b"{}".to_vec()));
        kept_and_answered(&*store, &crypto, "a1", &get, &good(&get).await.unwrap()).await;
        kept_and_answered(&*store, &crypto, "b1", &post, &good(&post).await.unwrap()).await;

        // Not another session's to drop.
        assert_eq!(
            cancel(&*store, &pool, "org", "ws", "s2", "a1").await,
            Cancel::NotFound
        );
        for expected in [Cancel::Dropped, Cancel::Already] {
            assert_eq!(
                cancel(&*store, &pool, "org", "ws", "s1", "a1").await,
                expected
            );
        }
        assert!(store
            .same_call("org", "ws", "s1", &get.fingerprint("s1"))
            .await
            .is_none());
        // The record is still read by its id.
        let dropped = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("kept");
        assert!(dropped.collected);
        assert!(read_answer(&*store, &crypto, &dropped)
            .await
            .expect("the store answers")
            .is_some());

        assert_eq!(
            cancel(&*store, &pool, "org", "ws", "s1", "b1").await,
            Cancel::Conflict
        );
        assert_eq!(
            store
                .same_call("org", "ws", "s1", &post.fingerprint("s1"))
                .await
                .as_deref(),
            Some("b1")
        );
    }

    /// Take all the room `org` has left in `store`, and say how much it was.
    async fn fill_room(store: &dyn ApprovalStore, org: &str) -> u64 {
        let mut left = 0;
        for step in [1 << 20, 1 << 10, 1] {
            while store.take_room(org, step).await {
                left += step;
            }
        }
        left
    }

    /// An organization with no room left keeps no call: the caller is told
    /// so, to hold the call on its connection instead.
    #[tokio::test]
    async fn a_call_its_organization_has_no_room_for_is_not_kept() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        fill_room(&*store, "org").await;

        let mut recorded = false;
        let kept: Option<Response<TestBody>> =
            keep(&*store, &crypto, &card("a1", &stored), &stored, || {
                recorded = true;
            })
            .await;
        assert!(kept.is_none(), "kept with no room");
        assert!(!recorded);
        assert!(store.list_pending("org", "ws").await.is_empty());
        assert!(store
            .same_call("org", "ws", "s1", &stored.fingerprint("s1"))
            .await
            .is_none());

        // Another organization's room is its own.
        let mut elsewhere = card("b1", &stored);
        elsewhere.organization_id = "org2".to_string();
        let kept: Option<Response<TestBody>> =
            keep(&*store, &crypto, &elsewhere, &stored, || {}).await;
        assert!(kept.is_some());
    }

    /// What is left of a fresh organization's room after one session sent
    /// `calls` to be kept, each under an id of its own.
    async fn left_after(calls: &[Call]) -> u64 {
        let store = approval::in_memory();
        let crypto = crypto();
        for (n, stored) in calls.iter().enumerate() {
            let kept: Option<Response<TestBody>> = keep(
                &*store,
                &crypto,
                &card(&format!("a{n}"), stored),
                stored,
                || {},
            )
            .await;
            assert!(kept.is_some());
        }
        fill_room(&*store, "org").await
    }

    /// A call takes room for what it holds in the store: its sealed bytes,
    /// and something for its card and its record however small it is.
    #[tokio::test]
    async fn a_kept_call_takes_room_for_its_bytes_and_its_card() {
        let untouched = left_after(&[]).await;
        assert_eq!(untouched, approval::kept::ORG_BYTES_MAX);

        let took_small = untouched - left_after(&[call(&[], b"{}")]).await;
        assert!(
            took_small > approval::kept::CALL_ROOM_OVERHEAD,
            "its sealed bytes and its card too"
        );
        assert!(took_small < 8 * 1024, "little beside what it holds");

        let large = call(&[], &vec![b'x'; BODY_MAX]);
        let took_large = untouched - left_after(&[large]).await;
        assert!(took_large > BODY_MAX as u64, "less than it holds");
    }

    /// Only a call that is stored takes room. One refused because its
    /// session has as many waiting as it may, and one its session already
    /// has, hold nothing in the store: a session at its cap does not use up
    /// the room its whole organization shares.
    #[tokio::test]
    async fn a_call_that_is_not_stored_takes_no_room() {
        let numbered = |n: usize| call(&[], format!("{{\"n\":{n}}}").as_bytes());
        let waiting: Vec<Call> = (0..approval::kept::SESSION_MAX).map(numbered).collect();
        let held = left_after(&waiting).await;

        // One more than the session may have waiting, and the first again.
        let mut sent = waiting.clone();
        sent.push(numbered(approval::kept::SESSION_MAX));
        sent.push(numbered(0));
        assert_eq!(left_after(&sent).await, held);
    }

    /// With no room left for an answer, the call still settles as answered.
    /// A service's answer keeps its status: its agent reads that the call
    /// ran, and that the body was not kept. The gateway's own refusal keeps
    /// its status and its name, and its agent reads that nothing was sent.
    #[tokio::test]
    async fn an_answer_its_organization_has_no_room_for_keeps_its_head_alone() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        for id in ["a1", "a2"] {
            let mut again = stored.clone();
            again.path = format!("/v1/{id}");
            let _: Option<Response<TestBody>> =
                keep(&*store, &crypto, &card(id, &again), &again, || {}).await;
        }
        fill_room(&*store, "org").await;

        let claimed = claim_waiting(&*store, "org", "ws", "a1")
            .await
            .expect("claimed");
        let answer = Answer::capture(&stored, answered(201, b"{\"sent\":1}".to_vec()))
            .await
            .unwrap();
        assert!(settle_answered(&*store, &crypto, &claimed, &answer).await);
        let Some(Standing::Settled(settled)) = standing(&*store, "org", "ws", "a1")
            .await
            .expect("the store answers")
        else {
            panic!("settled");
        };
        assert_eq!(settled.outcome, Outcome::Answered);
        let kept = answer_of(&*store, &crypto, &settled)
            .await
            .expect("the store answers")
            .expect("kept");
        assert_eq!(kept, answer.head_only());
        assert_eq!((kept.status, kept.body_kept, kept.own), (201, false, false));
        assert!(kept.headers.is_empty() && kept.body.is_empty());
        let resp: Response<TestBody> = kept.into_response("a1");
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let body = body_json(resp).await;
        assert_eq!(body["error"], response::ERROR_APPROVAL_ANSWER_TOO_LARGE);
        assert_eq!(body["status"], 201);

        let claimed = claim_waiting(&*store, "org", "ws", "a2")
            .await
            .expect("claimed");
        let refusal: Response<hooks::ForwardResponseBody> =
            response::approval_no_longer_valid("a2");
        let refusal = Answer::capture(&stored, refusal).await.unwrap();
        assert!(refusal.own && !refusal.body.is_empty());
        assert!(settle_answered(&*store, &crypto, &claimed, &refusal).await);
        let Some(Standing::Settled(settled)) = standing(&*store, "org", "ws", "a2")
            .await
            .expect("the store answers")
        else {
            panic!("settled");
        };
        let kept = answer_of(&*store, &crypto, &settled)
            .await
            .expect("the store answers")
            .expect("kept");
        assert_eq!(kept, refusal.head_only());
        assert_eq!((kept.status, kept.body_kept, kept.own), (403, false, true));
        assert!(kept.body.is_empty());
        let mut named: Vec<(&str, &[u8])> = kept
            .headers
            .iter()
            .map(|header| (header.name.as_str(), header.value.as_slice()))
            .collect();
        named.sort_unstable();
        assert_eq!(
            named,
            [
                (response::DECISION_HEADER, b"blocked".as_slice()),
                (
                    response::ERROR_HEADER,
                    response::ERROR_APPROVAL_NO_LONGER_VALID.as_bytes()
                ),
                (response::SHOULD_RETRY_HEADER, b"false".as_slice()),
            ]
        );
        // Told as a refusal, never as a call that ran.
        let resp: Response<TestBody> = kept.into_response("a2");
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(resp.headers()[response::SHOULD_RETRY_HEADER], "false");
        assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], "a2");
        assert!(resp.extensions().get::<response::GatewayAnswer>().is_some());
        let body = body_json(resp).await;
        assert_eq!(body["error"], response::ERROR_APPROVAL_NO_LONGER_VALID);
        assert_eq!(body["approval_id"], "a2");
    }

    /// A refusal kept by its head alone is still that refusal: a rate limit
    /// that refused an approved call reads 429 `rate_limited` with its
    /// `Retry-After`, not a 403 of another name.
    #[tokio::test]
    async fn a_refusal_kept_by_its_head_alone_is_still_that_refusal() {
        let stored = call(&[], b"{}");
        let limited: Response<hooks::ForwardResponseBody> = response::rate_limited(1, "minute", 37);
        let whole = Answer::capture(&stored, limited).await.unwrap();
        assert!(whole.own && whole.body_kept);

        let resp: Response<TestBody> = whole.head_only().into_response("a1");
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        let headers = resp.headers();
        assert_eq!(headers[response::ERROR_HEADER], "rate_limited");
        assert_eq!(headers[response::DECISION_HEADER], "throttled");
        assert_eq!(headers["retry-after"], "37");
        assert!(headers.get(response::SHOULD_RETRY_HEADER).is_none());
        assert_eq!(headers[response::APPROVAL_ID_HEADER], "a1");
        assert_eq!(headers.get_all(response::ERROR_HEADER).iter().count(), 1);
        // Still the gateway's own, so each client reads it in its own
        // format.
        assert!(resp.extensions().get::<response::GatewayAnswer>().is_some());
        let body = body_json(resp).await;
        assert_eq!(body["error"], "rate_limited");
        assert_eq!(body["approval_id"], "a1");
        // What the limit was is gone with the body.
        assert!(body.get("limit").is_none());
    }

    /// The gateway's own refusal takes room as a service's answer does: one
    /// that lists a session's services is as long as the list.
    #[tokio::test]
    async fn the_gateways_own_refusal_takes_room_of_its_organizations() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let _: Option<Response<TestBody>> =
            keep(&*store, &crypto, &card("a1", &stored), &stored, || {}).await;
        let claimed = claim_waiting(&*store, "org", "ws", "a1")
            .await
            .expect("claimed");
        let refusal: Response<hooks::ForwardResponseBody> =
            response::approval_no_longer_valid("a1");
        let refusal = Answer::capture(&stored, refusal).await.unwrap();
        let sealed = Slot::of(&claimed.card)
            .seal_answer(&crypto, &refusal)
            .await
            .unwrap();
        // A head fits in what its call took when it was kept.
        let head = Slot::of(&claimed.card)
            .seal_answer(&crypto, &refusal.head_only())
            .await
            .unwrap();
        assert!(
            (head.len() as u64) < approval::kept::CALL_ROOM_OVERHEAD / 2,
            "a head of {} bytes",
            head.len()
        );

        assert!(settle_answered(&*store, &crypto, &claimed, &refusal).await);
        let Some(Standing::Settled(settled)) = standing(&*store, "org", "ws", "a1")
            .await
            .expect("the store answers")
        else {
            panic!("settled");
        };
        assert_eq!(
            answer_of(&*store, &crypto, &settled)
                .await
                .expect("the store answers")
                .expect("kept"),
            refusal,
            "kept whole while there is room"
        );
        let with_its_call_alone = left_after(std::slice::from_ref(&stored)).await;
        assert_eq!(
            with_its_call_alone - fill_room(&*store, "org").await,
            sealed.len() as u64
        );
    }

    #[tokio::test]
    async fn a_call_left_mid_send_is_never_claimed_to_be_sent_again() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let first = card("a1", &stored);
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &first, &stored, || {}).await;
        let mut held = store.claim("org", "ws", "a1").await.expect("claimed");
        if let Some(kept) = held.card.kept.as_mut() {
            kept.state = KeptState::Sending { approved_by: None };
        }
        // Whoever was sending it is gone: the card stays, the claim does not.
        store.release(&held).await.unwrap();

        assert!(claim_waiting(&*store, "org", "ws", "a1").await.is_none());
        let settled = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("settled");
        assert_eq!(settled.outcome, Outcome::Unknown);
    }

    /// A call kept as `id`, taken by a person's approval and marked as
    /// sending: the call in its sender's hands, and the approval it goes
    /// out with.
    async fn approved_call(
        store: &dyn ApprovalStore,
        crypto: &CryptoService,
        id: &str,
        stored: &Call,
    ) -> (Claimed, Approved) {
        let _: Option<Response<TestBody>> =
            keep(store, crypto, &card(id, stored), stored, || {}).await;
        let claimed = claim_waiting(store, "org", "ws", id)
            .await
            .expect("claimed");
        let sending = mark_sending(store, claimed, Some("user-1".to_string()))
            .await
            .expect("marked");
        let approved = Approved::of(&sending.card, stored).expect("a kept call's card");
        (sending, approved)
    }

    /// The kept state of the call `id`, while its card is there.
    async fn kept_now(store: &dyn ApprovalStore, id: &str) -> Kept {
        match standing(store, "org", "ws", id)
            .await
            .expect("the store answers")
        {
            Some(Standing::Open(card)) => card.kept.expect("a kept call's card"),
            other => panic!("the call no longer waits: {other:?}"),
        }
    }

    #[tokio::test]
    async fn an_approved_call_reads_as_sending_and_nobody_else_takes_it() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let (_, approved) = approved_call(&*store, &crypto, "a1", &stored).await;

        assert_eq!(approved.approved_by.as_deref(), Some("user-1"));
        assert_eq!(approved.sent(), Sent::No);
        assert_eq!(
            kept_now(&*store, "a1").await.state,
            KeptState::Sending {
                approved_by: Some("user-1".to_string())
            }
        );
        // A second approval, a denial, a cancel and the sweep all get this.
        assert!(claim_waiting(&*store, "org", "ws", "a1").await.is_none());
        // And it is still there: nothing settled it.
        assert_eq!(
            kept_now(&*store, "a1").await.state.as_str(),
            KeptState::Sending { approved_by: None }.as_str()
        );
    }

    #[tokio::test]
    async fn a_send_that_never_reached_its_service_waits_again_and_is_approved_again() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let (sending, approved) = approved_call(&*store, &crypto, "a1", &stored).await;

        // The pipeline's own answer for it is not what the call ends on.
        approved.note(Sent::NeverReached);
        let unreachable = Answer::capture(&stored, answered(502, b"{}".to_vec()))
            .await
            .unwrap();
        end_send(&*store, &crypto, &sending, &approved, Ok(unreachable)).await;

        let kept = kept_now(&*store, "a1").await;
        assert_eq!(kept.state, KeptState::Waiting);
        assert!(kept.unreachable, "its card says the last approval failed");
        assert!(store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .is_none());

        // A person approves again: it is theirs to take, and the mark goes.
        let again = claim_waiting(&*store, "org", "ws", "a1")
            .await
            .expect("free to take again");
        mark_sending(&*store, again, None).await.unwrap();
        assert!(!kept_now(&*store, "a1").await.unreachable);
    }

    #[tokio::test]
    async fn a_send_that_failed_before_anything_went_out_waits_again() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let (sending, approved) = approved_call(&*store, &crypto, "a1", &stored).await;

        let failed = Err(anyhow::anyhow!("the database did not answer"));
        end_send(&*store, &crypto, &sending, &approved, failed).await;

        let kept = kept_now(&*store, "a1").await;
        assert_eq!(kept.state, KeptState::Waiting);
        assert!(kept.unreachable);
    }

    #[tokio::test]
    async fn a_send_its_service_answered_settles_with_that_answer() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let (sending, approved) = approved_call(&*store, &crypto, "a1", &stored).await;

        approved.note(Sent::Yes);
        approved.note_logged();
        let answer = Answer::capture(&stored, answered(201, br#"{"id":7}"#.to_vec()))
            .await
            .unwrap();
        end_send(&*store, &crypto, &sending, &approved, Ok(answer.clone())).await;

        let settled = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("settled");
        assert_eq!(settled.outcome, Outcome::Answered);
        assert_eq!(
            answer_of(&*store, &crypto, &settled)
                .await
                .expect("the store answers"),
            Some(answer)
        );
    }

    #[tokio::test]
    async fn a_call_refused_when_it_was_to_be_sent_settles_with_the_refusal() {
        let store = approval::in_memory();
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let (sending, approved) = approved_call(&*store, &crypto, "a1", &stored).await;

        // Nothing went out: the pipeline answered for the gateway.
        let refusal: Response<hooks::ForwardResponseBody> =
            response::approval_no_longer_valid("a1");
        let refusal = Answer::capture(&stored, refusal).await.unwrap();
        end_send(&*store, &crypto, &sending, &approved, Ok(refusal)).await;

        let settled = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("settled");
        assert_eq!(settled.outcome, Outcome::Answered);
        // Its agent, sending the same call again, reads the refusal.
        let resp: Response<TestBody> =
            same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried())
                .await
                .expect("still there");
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], "a1");
        // Still the gateway's own, for a client told it in its own shape.
        assert!(resp.extensions().get::<response::GatewayAnswer>().is_some());
        assert_eq!(
            body_json(resp).await["error"],
            response::ERROR_APPROVAL_NO_LONGER_VALID
        );
    }

    #[tokio::test]
    async fn a_send_with_no_answer_is_unknown_and_never_sent_again() {
        let crypto = crypto();
        let stored = call(&[], b"{}");
        let timed_out = Answer::capture(&stored, answered(504, b"{}".to_vec()))
            .await
            .unwrap();
        // The pipeline said no answer came, or it failed after the send.
        let endings: [(Sent, anyhow::Result<Answer>); 3] = [
            (Sent::NoAnswer, Ok(timed_out)),
            (
                Sent::NoAnswer,
                Err(anyhow::anyhow!("the send took too long")),
            ),
            (Sent::Yes, Err(anyhow::anyhow!("the answer broke off"))),
        ];
        for (sent, answer) in endings {
            let store = approval::in_memory();
            let (sending, approved) = approved_call(&*store, &crypto, "a1", &stored).await;
            approved.note(sent);
            end_send(&*store, &crypto, &sending, &approved, answer).await;

            let settled = store
                .settled("org", "ws", "a1")
                .await
                .expect("the store answers")
                .expect("settled");
            assert_eq!(settled.outcome, Outcome::Unknown, "{sent:?}");
            assert!(claim_waiting(&*store, "org", "ws", "a1").await.is_none());
            let resp: Response<TestBody> =
                same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried())
                    .await
                    .expect("still there");
            // Never a status a client sends again by itself: a second send
            // would be a new call, for a person to approve a second time.
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            assert_eq!(resp.headers()["x-should-retry"], "false");
            assert_eq!(
                body_json(resp).await["error"],
                response::ERROR_APPROVAL_RESULT_UNKNOWN
            );
        }
    }

    #[tokio::test]
    async fn an_approved_call_whose_session_stopped_is_not_sent_and_says_why() {
        let crypto = crypto();
        let stored = call(&[], b"{}");
        for (why, error) in [
            (Stopped::Over, response::ERROR_SESSION_OVER),
            (Stopped::Paused, response::ERROR_SESSION_PAUSED),
        ] {
            let store = approval::in_memory();
            let (sending, approved) = approved_call(&*store, &crypto, "a1", &stored).await;
            end_stopped(&*store, &crypto, &sending, &stored, &approved, why).await;

            let settled = store
                .settled("org", "ws", "a1")
                .await
                .expect("the store answers")
                .expect("settled");
            assert_eq!(settled.outcome, Outcome::Answered);
            let resp: Response<TestBody> =
                same_call_answer(&*store, &crypto, "org", "ws", "a1", &carried())
                    .await
                    .expect("still there");
            assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(resp.headers()[response::APPROVAL_ID_HEADER], "a1");
            assert_eq!(body_json(resp).await["error"], error);
        }
    }

    /// A pool that refuses every connection: the database is down.
    fn no_database() -> sqlx::PgPool {
        sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(50))
            .connect_lazy("postgres://unused:unused@127.0.0.1:9/unused")
            .expect("lazy pool")
    }

    /// With no record there is no cancel: the call waits on as it stood, for
    /// a person or for a cancel that can be recorded.
    #[tokio::test]
    async fn a_cancel_that_cannot_be_recorded_leaves_the_call_waiting() {
        let store = approval::in_memory();
        let crypto = crypto();
        let pool = no_database();
        let stored = call(&[], b"{}");
        let first = card("a1", &stored);
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &first, &stored, || {}).await;

        assert_eq!(
            cancel(&*store, &pool, "org", "ws", "s1", "a1").await,
            Cancel::Unrecorded
        );
        match standing(&*store, "org", "ws", "a1")
            .await
            .expect("the store answers")
        {
            Some(Standing::Open(card)) => assert_eq!(*card, first),
            other => panic!("the call does not wait as it stood: {other:?}"),
        }
        assert_eq!(
            store
                .same_call("org", "ws", "s1", &stored.fingerprint("s1"))
                .await
                .as_deref(),
            Some("a1")
        );
        // Its claim was given back: a person can still answer it.
        assert!(claim_waiting(&*store, "org", "ws", "a1").await.is_some());
    }

    /// A database that takes a connection and never answers: the record of
    /// a cancel never comes.
    async fn silent_database() -> sqlx::PgPool {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("local addr").port();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket);
            }
        });
        sqlx::postgres::PgPoolOptions::new()
            // Longer than a claim: only the cancel's own bound ends the wait.
            .acquire_timeout(Duration::from_secs(2 * approval::kept::CLAIM_SECS))
            .connect_lazy(&format!(
                "postgres://unused:unused@127.0.0.1:{port}/unused?sslmode=disable"
            ))
            .expect("lazy pool")
    }

    /// A cancel holds the call's claim while it is recorded, and a person's
    /// approval is turned away for as long. So a record that does not come
    /// is given up soon, long before the claim ends, and the call waits on
    /// for a person.
    #[tokio::test(start_paused = true)]
    async fn a_cancel_whose_record_does_not_come_gives_the_call_back_inside_its_claim() {
        let store = approval::in_memory();
        let crypto = crypto();
        let pool = silent_database().await;
        let stored = call(&[], b"{}");
        let first = card("a1", &stored);
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &first, &stored, || {}).await;

        let asked = tokio::time::Instant::now();
        assert_eq!(
            cancel(&*store, &pool, "org", "ws", "s1", "a1").await,
            Cancel::Unrecorded
        );
        let took = asked.elapsed();
        assert!(
            took >= CANCEL_RECORD_MAX && took < Duration::from_secs(approval::kept::CLAIM_SECS / 2),
            "the cancel gave up after {took:?}"
        );
        match standing(&*store, "org", "ws", "a1")
            .await
            .expect("the store answers")
        {
            Some(Standing::Open(card)) => assert_eq!(*card, first),
            other => panic!("the call does not wait as it stood: {other:?}"),
        }
        // Its claim was given back, not left to run out: a person's
        // approval takes the call at once.
        assert!(claim_waiting(&*store, "org", "ws", "a1").await.is_some());
    }

    /// A call that is not a waiting call of the session is answered before
    /// anything is recorded.
    #[tokio::test]
    async fn a_cancel_of_a_call_that_does_not_wait_for_this_session_records_nothing() {
        let store = approval::in_memory();
        let crypto = crypto();
        // Never asked: every answer here would be `Unrecorded` otherwise.
        let pool = no_database();
        let stored = call(&[], b"{}");
        let first = card("a1", &stored);
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &first, &stored, || {}).await;

        assert_eq!(
            cancel(&*store, &pool, "org", "ws", "other-session", "a1").await,
            Cancel::NotFound
        );
        assert_eq!(
            cancel(&*store, &pool, "org", "other-ws", "s1", "a1").await,
            Cancel::NotFound
        );
        assert_eq!(
            cancel(&*store, &pool, "org", "ws", "s1", "nope").await,
            Cancel::NotFound
        );

        // One that is being sent is not cancelled, nor one that was sent.
        let claimed = claim_waiting(&*store, "org", "ws", "a1")
            .await
            .expect("claimed");
        assert_eq!(
            cancel(&*store, &pool, "org", "ws", "s1", "a1").await,
            Cancel::Conflict
        );
        assert!(settle(&*store, &claimed, Outcome::Unknown, None).await);
        assert_eq!(
            cancel(&*store, &pool, "org", "ws", "s1", "a1").await,
            Cancel::Conflict
        );
    }

    /// Against the test database: a session cancels its own waiting call
    /// once, and the cancel is recorded once, by ids alone, before the call
    /// reads as cancelled.
    #[tokio::test]
    async fn kept_cancel_pg_a_session_cancels_its_waiting_call_once_and_it_is_recorded_once() {
        use crate::test_support::{org, reset_sessions, session_row, test_pool, workspace};

        let Some(pool) = test_pool().await else {
            return;
        };
        const P: &str = "keptcancel-";
        let (org_id, vault, session) = (format!("{P}org"), format!("{P}v1"), format!("{P}s1"));
        let like = format!("{P}%");
        sqlx::query("DELETE FROM audit_logs WHERE organization_id LIKE $1")
            .bind(&like)
            .execute(&pool)
            .await
            .unwrap();
        reset_sessions(&pool, P).await;
        for sql in [
            "DELETE FROM vaults WHERE id LIKE $1",
            "DELETE FROM organizations WHERE id LIKE $1",
        ] {
            sqlx::query(sql).bind(&like).execute(&pool).await.unwrap();
        }
        org(&pool, &org_id).await;
        workspace(&pool, &vault, &org_id).await;
        session_row(&pool, &session, &vault, &org_id).await;

        let store = approval::in_memory();
        let crypto = crypto();
        let (tx, mut rx) = tokio::sync::mpsc::channel::<(String, serde_json::Value)>(8);
        let app = axum::Router::new().route(
            "/hook",
            axum::routing::post(
                move |headers: axum::http::HeaderMap, body: axum::body::Bytes| {
                    let tx = tx.clone();
                    async move {
                        let event = headers
                            .get("x-onecli-event")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or_default()
                            .to_string();
                        let json: serde_json::Value =
                            serde_json::from_slice(&body).expect("json body");
                        let _ = tx.send((event, json)).await;
                        axum::http::StatusCode::NO_CONTENT
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let webhook_server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let cfg = approval::webhook::WebhookConfig::from_env_values(
            Some(&format!("http://{addr}/hook")),
            None,
            Some("5"),
            None,
        )
        .unwrap()
        .unwrap();
        let _registered = approval::webhook::ScopedTestWebhook::register(
            &vault,
            approval::webhook::ApprovalWebhook::build(cfg)
                .await
                .unwrap(),
        );

        let stored = call(&[("authorization", "Bearer never-recorded")], b"{}");
        let mut waiting = card("a1", &stored);
        waiting.organization_id.clone_from(&org_id);
        waiting.workspace_id.clone_from(&vault);
        waiting.session_id.clone_from(&session);
        if let Some(kept) = waiting.kept.as_mut() {
            kept.fingerprint = stored.fingerprint(&session);
        }
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &waiting, &stored, || {}).await;
        let (ev, body) = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv())
            .await
            .expect("pending webhook")
            .expect("channel open");
        assert_eq!(ev, "approval.pending");
        assert_eq!(body["id"], "a1");

        // A session the vault does not have records nothing and cancels
        // nothing, even when the store would let it.
        assert!(
            db::record_kept_call_cancelled(&pool, &org_id, &vault, "nobody", "a1")
                .await
                .is_err()
        );
        assert!(
            db::record_kept_call_cancelled(&pool, "another-org", &vault, &session, "a1")
                .await
                .is_err()
        );

        for expected in [Cancel::Now, Cancel::Already] {
            assert_eq!(
                cancel(&*store, &pool, &org_id, &vault, &session, "a1").await,
                expected
            );
        }
        let (ev, body) = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv())
            .await
            .expect("cancelled webhook")
            .expect("channel open");
        assert_eq!(ev, "approval.resolved");
        assert_eq!(body["id"], "a1");
        assert_eq!(body["vaultId"], vault);
        assert_eq!(body["outcome"], "cancelled");
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(80), rx.recv())
                .await
                .is_err(),
            "idempotent second cancel must not emit another approval.resolved"
        );
        webhook_server.abort();
        // Its agent knows it cancelled: the same call sent again is new.
        assert!(store
            .same_call(&org_id, &vault, &session, &stored.fingerprint(&session))
            .await
            .is_none());

        let rows: Vec<serde_json::Value> = sqlx::query_scalar(
            "SELECT jsonb_build_object(
                'vault', vault_id, 'action', action, 'resource', resource, 'status', status,
                'source', source, 'actorKind', actor_kind, 'systemActor', system_actor,
                'userId', user_id, 'metadata', metadata)
             FROM audit_logs WHERE organization_id = $1",
        )
        .bind(&org_id)
        .fetch_all(&pool)
        .await
        .unwrap();
        // The second cancel changed nothing, so it recorded nothing. The
        // session acted: no person is named.
        assert_eq!(
            rows,
            vec![serde_json::json!({
                "vault": vault,
                "action": "update",
                "resource": "agent-session",
                "status": "success",
                "source": "api",
                "actorKind": "system",
                "systemActor": "agent-session",
                "userId": null,
                "metadata": {
                    "sessionId": session,
                    "vaultId": vault,
                    "by": "session",
                    "cancelledApprovalId": "a1",
                },
            })]
        );
    }

    #[tokio::test]
    async fn kept_lifecycle_delivers_pending_and_resolved_webhooks() {
        let (tx, mut rx) = tokio::sync::mpsc::channel::<(String, serde_json::Value)>(16);
        let app = axum::Router::new().route(
            "/hook",
            axum::routing::post(
                move |headers: axum::http::HeaderMap, body: axum::body::Bytes| {
                    let tx = tx.clone();
                    async move {
                        let event = headers
                            .get("x-onecli-event")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or_default()
                            .to_string();
                        let json: serde_json::Value =
                            serde_json::from_slice(&body).expect("json body");
                        let _ = tx.send((event, json)).await;
                        axum::http::StatusCode::NO_CONTENT
                    }
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let workspace_id = "ws-kept-webhook";
        let cfg = approval::webhook::WebhookConfig::from_env_values(
            Some(&format!("http://{addr}/hook")),
            None,
            Some("5"),
            None,
        )
        .unwrap()
        .unwrap();
        let _registered = approval::webhook::ScopedTestWebhook::register(
            workspace_id,
            approval::webhook::ApprovalWebhook::build(cfg)
                .await
                .unwrap(),
        );

        let store = approval::in_memory();
        let crypto = crypto();

        let make_card = |id: &str, body: &[u8]| {
            let req = call(&[], body);
            let mut c = card(id, &req);
            c.workspace_id = workspace_id.to_string();
            (req, c)
        };

        async fn recv(
            rx: &mut tokio::sync::mpsc::Receiver<(String, serde_json::Value)>,
        ) -> (String, serde_json::Value) {
            tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv())
                .await
                .expect("timed out waiting for webhook")
                .expect("channel open")
        }

        // 1. Keep stores a card and emits approval.pending; duplicate keep does not;
        //    wait_again (unreachable retry) does not emit approval.resolved; refuse emits denied.
        let (req1, card1) = make_card("kept-deny", b"{\"n\":1}");
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &card1, &req1, || {}).await;
        let (ev, body) = recv(&mut rx).await;
        assert_eq!(ev, "approval.pending");
        assert_eq!(body["id"], "kept-deny");
        assert_eq!(body["vaultId"], workspace_id);
        assert_eq!(body["kept"], true);
        assert_eq!(body["state"], "waiting");

        let mut dup = card1.clone();
        dup.id = "kept-deny-dup".to_string();
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &dup, &req1, || {}).await;
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(80), rx.recv())
                .await
                .is_err(),
            "duplicate keep must not emit another approval.pending"
        );

        let claimed = claim_waiting(&*store, "org", workspace_id, "kept-deny")
            .await
            .unwrap();
        wait_again(&*store, &claimed).await;
        let (ev, body) = recv(&mut rx).await;
        assert_eq!(ev, "approval.pending");
        assert_eq!(body["id"], "kept-deny");
        assert_eq!(body["state"], "waiting");
        assert_eq!(body["sendFailure"], "unreachable");
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(80), rx.recv())
                .await
                .is_err(),
            "wait_again must only re-emit approval.pending, never approval.resolved"
        );

        let claimed = claim_waiting(&*store, "org", workspace_id, "kept-deny")
            .await
            .unwrap();
        assert!(refuse(&*store, &claimed, Rejection::Declined, Some("u1".into())).await);
        let (ev, body) = recv(&mut rx).await;
        assert_eq!(ev, "approval.resolved");
        assert_eq!(body["id"], "kept-deny");
        assert_eq!(body["outcome"], "denied");

        // 2. Expired kept call emits approval.resolved with outcome "expired".
        let (req2, card2) = make_card("kept-expire", b"{\"n\":2}");
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &card2, &req2, || {}).await;
        let (ev, _) = recv(&mut rx).await;
        assert_eq!(ev, "approval.pending");
        let claimed = claim_waiting(&*store, "org", workspace_id, "kept-expire")
            .await
            .unwrap();
        assert!(refuse(&*store, &claimed, Rejection::Expired, None).await);
        let (ev, body) = recv(&mut rx).await;
        assert_eq!(ev, "approval.resolved");
        assert_eq!(body["id"], "kept-expire");
        assert_eq!(body["outcome"], "expired");

        // 3. Approved + answered kept call emits approval.resolved with outcome "approved".
        let (req3, card3) = make_card("kept-answer", b"{\"n\":3}");
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &card3, &req3, || {}).await;
        let (ev, _) = recv(&mut rx).await;
        assert_eq!(ev, "approval.pending");
        let claimed = claim_waiting(&*store, "org", workspace_id, "kept-answer")
            .await
            .unwrap();
        let ans = Answer {
            status: 200,
            headers: Vec::new(),
            body: b"ok".to_vec(),
            body_kept: true,
            address: None,
            own: false,
            decided: None,
        };
        assert!(settle_answered(&*store, &crypto, &claimed, &ans).await);
        let (ev, body) = recv(&mut rx).await;
        assert_eq!(ev, "approval.resolved");
        assert_eq!(body["id"], "kept-answer");
        assert_eq!(body["outcome"], "approved");

        // 4. Whole-command approval resolves both the primary card (approve_command)
        //    and a sibling card (end_for_command) with outcome "approved".
        let (req4, card4) = make_card("kept-cmd-1", b"{\"n\":4}");
        let (req5, card5) = make_card("kept-cmd-2", b"{\"n\":5}");
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &card4, &req4, || {}).await;
        let (ev, _) = recv(&mut rx).await;
        assert_eq!(ev, "approval.pending");
        let _: Option<Response<TestBody>> = keep(&*store, &crypto, &card5, &req5, || {}).await;
        let (ev, _) = recv(&mut rx).await;
        assert_eq!(ev, "approval.pending");

        let claimed4 = claim_waiting(&*store, "org", workspace_id, "kept-cmd-1")
            .await
            .unwrap();
        let pass_key = PassKey {
            organization_id: "org".to_string(),
            workspace_id: workspace_id.to_string(),
            session_id: "s1".to_string(),
            command: "cmd-digest".to_string(),
        };
        let pass = Pass {
            approval_id: "kept-cmd-1".to_string(),
            triggered_at: "2026-01-01T00:00:00Z".to_string(),
            approved_by: Some("u1".to_string()),
            writes: true,
        };
        assert!(approve_command(&*store, &claimed4, &pass_key, &pass)
            .await
            .unwrap());
        let (ev, body) = recv(&mut rx).await;
        assert_eq!(ev, "approval.resolved");
        assert_eq!(body["id"], "kept-cmd-1");
        assert_eq!(body["outcome"], "approved");

        let claimed5 = claim_waiting(&*store, "org", workspace_id, "kept-cmd-2")
            .await
            .unwrap();
        assert!(end_for_command(&*store, &claimed5, Some("u1".into())).await);
        let (ev, body) = recv(&mut rx).await;
        assert_eq!(ev, "approval.resolved");
        assert_eq!(body["id"], "kept-cmd-2");
        assert_eq!(body["outcome"], "approved");

        server.abort();
    }
}

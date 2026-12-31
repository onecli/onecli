//! Pre-built gateway responses for common error conditions.

use approval::hold::Rejection;
use http_body_util::{Either, Full};
use hyper::body::Bytes;
use hyper::header::HeaderValue;
use hyper::{Response, StatusCode};

/// The header on every answer the gateway makes itself, naming why it
/// answered instead of the upstream. A forwarded answer carries none.
pub const DECISION_HEADER: &str = "x-onecli-decision";

/// The header on every error the gateway writes itself, naming its `error`
/// code. A client sent the answer in another shape (`crate::service_answer`)
/// still reads the code here. A forwarded answer carries none.
pub const ERROR_HEADER: &str = "x-onecli-error";

/// Why the gateway answered a request itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// No proxy credential, or one that did not check out.
    Unauthenticated,
    /// Too many: the address is blocked, or a policy rule's rate limit.
    Throttled,
    /// A policy, a reviewer or a gateway rule refused the request.
    Blocked,
    /// Held for a person's approval.
    NeedsApproval,
    /// The request needs a credential this agent session does not have.
    NoCredential,
    /// The destination is not one the gateway sends to.
    DestinationRefused,
    /// The account waits for a person to claim it, and the call carries no
    /// credential of its own.
    ClaimRequired,
}

impl Decision {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unauthenticated => "unauthenticated",
            Self::Throttled => "throttled",
            Self::Blocked => "blocked",
            Self::NeedsApproval => "needs_approval",
            Self::NoCredential => "no_credential",
            Self::DestinationRefused => "destination_refused",
            Self::ClaimRequired => "claim_required",
        }
    }
}

/// Mark an answer with the decision that made it.
pub fn decided<B>(decision: Decision, mut resp: Response<B>) -> Response<B> {
    resp.headers_mut()
        .insert(DECISION_HEADER, HeaderValue::from_static(decision.as_str()));
    resp
}

/// 429 Too Many Requests: this client address sent too many bad proxy
/// credentials and is blocked for a while. Nothing was checked.
pub fn throttled(retry_after_secs: u64) -> Response<axum::body::Body> {
    decided(Decision::Throttled, {
        let mut resp = json_error_axum(
            StatusCode::TOO_MANY_REQUESTS,
            serde_json::json!({
                "error": "throttled",
                "message": "Too many refused proxy credentials from this address. Wait, then retry with a valid one.",
            }),
        );
        if let Ok(val) = HeaderValue::try_from(retry_after_secs.to_string()) {
            resp.headers_mut().insert("retry-after", val);
        }
        resp
    })
}

/// The docs page an agent with no working session token is sent to: it
/// starts with `onecli status`, then goes on by whose computer the agent
/// runs on. The public docs, the same for every edition.
const AGENT_DOCS_URL: &str = "https://onecli.sh/docs/for-agents.md";

/// The body of both refusals of a missing or non-working session token:
/// `how` says where the token goes, and the same help follows. It never
/// says which kind of refusal it was (none, wrong, ended, paused).
fn unauthenticated_body(how: &str) -> serde_json::Value {
    serde_json::json!({
        "error": "unauthenticated",
        "message": format!(
            "{how} No token, or it stopped working? Run onecli status, or read {AGENT_DOCS_URL}"
        ),
    })
}

/// A 407 with a JSON `body`, the realm in `Proxy-Authenticate`. Not marked
/// [`GatewayAnswer`]: git's words would turn a refused pack request into a
/// `200`, and a client that answers a 407 (the CLI's local forwarder
/// retries it once) must still see the 407.
fn proxy_refused(body: serde_json::Value) -> Response<axum::body::Body> {
    let code = error_code(&body);
    let mut resp = json_axum(StatusCode::PROXY_AUTHENTICATION_REQUIRED, body);
    name_error(&mut resp, code);
    resp.headers_mut().insert(
        "proxy-authenticate",
        HeaderValue::from_static("Basic realm=\"OneCLI Gateway\""),
    );
    resp
}

/// 407 Proxy Authentication Required: session token is missing or invalid.
pub fn proxy_auth_required() -> Response<axum::body::Body> {
    decided(
        Decision::Unauthenticated,
        proxy_refused(unauthenticated_body(
            "Send the agent session's token (oc_agent_...) as the proxy password.",
        )),
    )
}

/// 401 Unauthorized: an address-form request with no session token, or
/// one that did not check out. One answer for every kind, as the 407.
pub fn bearer_required() -> Response<axum::body::Body> {
    decided(Decision::Unauthenticated, {
        let mut resp = json_error_axum(
            StatusCode::UNAUTHORIZED,
            unauthenticated_body(
                "Send the agent session's token (oc_agent_...) as Authorization: Bearer <token>.",
            ),
        );
        resp.headers_mut().insert(
            "www-authenticate",
            HeaderValue::from_static("Bearer realm=\"OneCLI Gateway\""),
        );
        resp
    })
}

/// The same 407, with a body that says to use TLS: a session token
/// sent over the plain port of a gateway that serves TLS on it. The body
/// names no part of the credential.
pub fn proxy_auth_required_use_tls() -> Response<axum::body::Body> {
    decided(
        Decision::Unauthenticated,
        proxy_refused(serde_json::json!({
            "error": "use_tls",
            "message": "This gateway takes agent session tokens over TLS only. Use the https:// proxy URL.",
        })),
    )
}

/// A proxy request (CONNECT or absolute form) on the forwarded port, which
/// serves the address form and the gateway's own routes only.
pub fn not_on_forwarded_port() -> Response<axum::body::Body> {
    decided(Decision::DestinationRefused, {
        with_no_retry(json_error_axum(
            StatusCode::BAD_REQUEST,
            serde_json::json!({
                "error": "proxy_not_served",
                "message": "This port serves the address form and the gateway's own routes, not proxy requests.",
            }),
        ))
    })
}

/// A proxy request on the internal port, which serves the gateway's own
/// routes to the API only.
pub fn not_on_internal_port() -> Response<axum::body::Body> {
    decided(Decision::DestinationRefused, {
        with_no_retry(json_error_axum(
            StatusCode::BAD_REQUEST,
            serde_json::json!({
                "error": "proxy_not_served",
                "message": "This port serves the gateway's own routes, not proxy requests.",
            }),
        ))
    })
}

/// The address form's 401 for a session token sent over plain to a
/// gateway that serves TLS: the same `use_tls` error as the proxy's 407,
/// pointing at the https:// address rather than a proxy URL.
pub fn bearer_required_use_tls() -> Response<axum::body::Body> {
    decided(Decision::Unauthenticated, {
        let mut resp = json_error_axum(
            StatusCode::UNAUTHORIZED,
            serde_json::json!({
                "error": "use_tls",
                "message": "This gateway takes agent session tokens over TLS only. Use the https:// address.",
            }),
        );
        resp.headers_mut().insert(
            "www-authenticate",
            HeaderValue::from_static("Bearer realm=\"OneCLI Gateway\""),
        );
        resp
    })
}

/// Response body type used by [`super::forward::forward_request`].
pub type ForwardBody<S> = Either<Full<Bytes>, S>;

/// Shared by this crate's test modules: the body type the pre-built
/// responses are instantiated with in tests (the stream arm is never
/// produced by them), and the one way to read such a response back as JSON.
#[cfg(test)]
pub(crate) mod test_support {
    use super::{Either, ForwardBody};
    use hyper::body::{Bytes, Frame};
    use hyper::Response;

    pub(crate) type TestBody =
        ForwardBody<futures_util::stream::Empty<Result<Frame<Bytes>, context::BodyError>>>;

    pub(crate) async fn body_json(resp: Response<TestBody>) -> serde_json::Value {
        use http_body_util::BodyExt;
        let body = match resp.into_body() {
            Either::Left(full) => full.collect().await.expect("collect").to_bytes(),
            Either::Right(_) => panic!("expected a buffered body"),
        };
        serde_json::from_slice(&body).expect("valid JSON")
    }
}

// ── Guidance error codes ────────────────────────────────────────────────
//
// The stable `error` identifiers of the answers the gateway substitutes for
// an upstream auth failure on an uncredentialed request. Agents match on
// them, the gateway skill documents them, and the request log records which
// one a request received (`RequestDecision::NeedsConnection`), so the code in
// the body and the code in the log come from one definition.

/// Nothing in the vault serves this host: the agent asks its person for it.
pub const ERROR_NO_SERVICE: &str = "no_service";
/// The vault has a service for this host and the session does not include it.
pub const ERROR_NOT_IN_SESSION: &str = "not_in_session";
/// The service a request names is not one of the session's services for
/// its host.
pub const ERROR_SERVICE_NOT_FOUND: &str = "service_not_found";
/// A host-bound connection exists, but the request went to another host.
/// The session lists a service for this host and the vault has set no
/// permission for it.
pub const ERROR_PERMISSION_NOT_SET: &str = "permission_not_set";
/// The session lists a service for this host and the vault has the whole
/// service at never: its credential is withheld, the call is not blocked.
pub const ERROR_PERMISSION_NEVER: &str = "permission_never";
pub const ERROR_SERVICE_HOST_MISMATCH: &str = "service_host_mismatch";
/// The agent holds a credential for this host, but its value could not be
/// produced, so nothing was injected.
pub const ERROR_CREDENTIAL_UNAVAILABLE: &str = "credential_unavailable";
/// The connection's provider refused its stored credential for good: only
/// the user reconnecting the account fixes it. Also the answer to a git
/// request whose custom key the server rejected: only replacing the key
/// fixes it.
pub const ERROR_SERVICE_NEEDS_RECONNECT: &str = "service_needs_reconnect";
/// A plain `http://` request would have carried a credential that was not
/// allowed over clear text, so it was refused before anything was dialed.
pub const ERROR_CLEARTEXT_REFUSED: &str = "cleartext_refused";
/// A WebSocket upgrade would have carried a stored AWS credential. AWS takes
/// one only as a request signature, which the gateway makes for ordinary
/// HTTP requests alone, never for a WebSocket handshake, so the upgrade was
/// refused before anything was dialed.
pub const ERROR_WEBSOCKET_SIGNING_UNSUPPORTED: &str = "websocket_signing_unsupported";
/// The session's account waits for a person to claim it, and the request
/// would have carried no credential of the session's, so it was not sent.
pub const ERROR_CLAIM_REQUIRED: &str = "claim_required";
/// The session's account waits for a person to claim it, and it has sent
/// all the calls it may in this hour.
pub const ERROR_UNCLAIMED_RATE_LIMITED: &str = "unclaimed_rate_limited";

/// The name lookup for the destination did not answer in time, so the request
/// was refused before anything was sent. Clients match on it to tell a slow
/// resolver from an upstream that stalled (`upstream_timeout`).
pub const ERROR_DESTINATION_LOOKUP_TIMEOUT: &str = "destination_lookup_timeout";

// The dashboard-URL resolution lives in `crate::context` (shared with `main`'s
// startup warnings and the hooks' agent-facing responses); re-exported so existing
// paths hold.
pub use context::{dashboard_url, resolved_dashboard, DashboardUrlSource, DASHBOARD_URL_FALLBACK};

/// Build a JSON response with the given status code and body.
/// Used directly for gateway-authored success responses (token-endpoint and
/// default interceptions) and via [`json_error`] for error responses.
pub fn json<S>(status: StatusCode, body: serde_json::Value) -> Response<ForwardBody<S>> {
    let json = body.to_string();
    let mut response = Response::new(Either::Left(Full::new(Bytes::from(json))));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert("content-type", HeaderValue::from_static("application/json"));
    response
}

/// Marks an error the gateway wrote itself, never the upstream's, so it can
/// be put in words its client shows (`crate::git_answer`,
/// `crate::service_answer`).
/// Kept on the response, never sent.
#[derive(Debug, Clone, Copy)]
pub struct GatewayAnswer;

/// The bytes of an answer the gateway wrote itself ([`GatewayAnswer`]),
/// read back to be put in the words of the client that asked. It is whole
/// in memory already, so it is read whatever its length: an answer that
/// lists a session's services is as long as the list.
pub async fn own_answer_bytes(body: axum::body::Body) -> Bytes {
    axum::body::to_bytes(body, usize::MAX)
        .await
        .unwrap_or_default()
}

/// The `error` code of an answer's `body`, as the value of [`ERROR_HEADER`].
fn error_code(body: &serde_json::Value) -> Option<HeaderValue> {
    HeaderValue::from_str(body.get("error")?.as_str()?).ok()
}

/// Name the error `response` is in [`ERROR_HEADER`].
fn name_error<B>(response: &mut Response<B>, code: Option<HeaderValue>) {
    if let Some(code) = code {
        response.headers_mut().insert(ERROR_HEADER, code);
    }
}

/// Build a JSON error response with the given status code and body.
/// Used by `forward_request` (MITM and HTTP proxy forwarding path).
pub fn json_error<S>(status: StatusCode, body: serde_json::Value) -> Response<ForwardBody<S>> {
    let code = error_code(&body);
    let mut response = json(status, body);
    name_error(&mut response, code);
    response.extensions_mut().insert(GatewayAnswer);
    response
}

/// Build a JSON response with `axum::body::Body`, as [`json`] does.
fn json_axum(status: StatusCode, body: serde_json::Value) -> Response<axum::body::Body> {
    let mut response = Response::new(axum::body::Body::from(body.to_string()));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert("content-type", HeaderValue::from_static("application/json"));
    response
}

/// Build a JSON error response with `axum::body::Body`.
/// Used by `handle_connect` and `handle_http_proxy` (before forwarding).
fn json_error_axum(status: StatusCode, body: serde_json::Value) -> Response<axum::body::Body> {
    let code = error_code(&body);
    let mut response = json_axum(status, body);
    name_error(&mut response, code);
    response.extensions_mut().insert(GatewayAnswer);
    response
}

/// Mark a response as non-transient so clients know not to retry.
pub fn with_no_retry<B>(mut resp: Response<B>) -> Response<B> {
    resp.headers_mut()
        .insert(SHOULD_RETRY_HEADER, HeaderValue::from_static("false"));
    resp
}

/// The header that tells a client not to send the call again by itself
/// ([`with_no_retry`]).
pub const SHOULD_RETRY_HEADER: &str = "x-should-retry";

/// 400 Bad Request: the proxy target is not a plain `host[:port]` (it
/// names a user, or no host). Echoes nothing of the request: the userinfo
/// part can be a `user:password`.
pub fn invalid_proxy_target() -> Response<axum::body::Body> {
    decided(Decision::DestinationRefused, {
        with_no_retry(json_error_axum(
            StatusCode::BAD_REQUEST,
            serde_json::json!({
                "error": "invalid_proxy_target",
                "message": "The proxy target must be a plain host[:port]. A user or password in the URL authority is not accepted.",
            }),
        ))
    })
}

/// 502 Bad Gateway — generic internal error (axum body).
pub fn bad_gateway() -> Response<axum::body::Body> {
    json_error_axum(
        StatusCode::BAD_GATEWAY,
        serde_json::json!({
            "error": "bad_gateway",
            "message": "OneCLI gateway internal error.",
        }),
    )
}

/// The most services the refusal's sentence spells out. `services` has all.
const CHOICES_IN_WORDS: usize = 5;

/// The services of a refusal in words, each with its id, so an agent that
/// reads only the sentence can still name the right one. A label is a
/// person's own text or an account's address: it is cleaned like any other.
fn choices_in_words(services: &[crate::connect::ServiceChoice]) -> String {
    let mut named: Vec<String> = services
        .iter()
        .take(CHOICES_IN_WORDS)
        .map(|s| {
            let app = s.display_name.unwrap_or(s.provider.as_str());
            match s.label.as_deref() {
                Some(label) => format!(
                    "{app} {} (id {})",
                    inject::secret_choice::display_label(label),
                    s.id
                ),
                None => format!("{app} (id {})", s.id),
            }
        })
        .collect();
    let more = services.len().saturating_sub(CHOICES_IN_WORDS);
    if more > 0 {
        named.push(format!("and {more} more in services"));
    }
    named.join(", ")
}

/// The shared body when more than one of the session's services serves a
/// request: several accounts of one app, several apps on one path, or
/// several custom keys on one slot. Each choice names its app.
fn multiple_services_json(services: &[crate::connect::ServiceChoice]) -> serde_json::Value {
    let hdr = crate::connect::SERVICE_ID_HEADER;
    serde_json::json!({
        "error": "multiple_services",
        "message": format!(
            "Nothing was sent: more than one service of this agent session serves this request: {}. \
             Send the same request again with the header {hdr}: <id> of the one your person means. \
             If you cannot tell which one from context, ask your person.",
            choices_in_words(services)
        ),
        "services": services,
        "header": hdr,
        "example": format!("{hdr}: {}", services.first().map(|c| c.id.as_str()).unwrap_or("SERVICE_ID")),
    })
}

/// 409 Conflict: several services serve the request, the agent must name one (axum body).
pub fn multiple_services_axum(
    services: &[crate::connect::ServiceChoice],
) -> Response<axum::body::Body> {
    with_no_retry(json_error_axum(
        StatusCode::CONFLICT,
        multiple_services_json(services),
    ))
}

/// 409 Conflict: several services serve the request, the agent must name one.
pub fn multiple_services<S>(
    services: &[crate::connect::ServiceChoice],
) -> Response<ForwardBody<S>> {
    with_no_retry(json_error(
        StatusCode::CONFLICT,
        multiple_services_json(services),
    ))
}

/// The body of `no_service`: the vault has nothing for this host. `url`
/// opens the known app's connect flow, or for any other host the new key
/// form with the host filled in ([`crate::links::add`]). It names the
/// session, so one page ends with both: added, and in the session.
fn no_service_json(
    hostname: &str,
    path: &str,
    vault_id: Option<&str>,
    session_id: Option<&str>,
) -> serde_json::Value {
    let url = crate::links::add(hostname, path, vault_id, session_id);
    match apps::guidance_provider_for(hostname, path) {
        Some((provider, display_name)) => serde_json::json!({
            "error": ERROR_NO_SERVICE,
            "message": format!(
                "{display_name} is not in this agent session's vault. \
                 A person can add it here: {url}"
            ),
            "provider": provider,
            "hostname": hostname,
            "url": url,
        }),
        None => serde_json::json!({
            "error": ERROR_NO_SERVICE,
            "message": format!(
                "Nothing in this agent session's vault serves {hostname}. \
                 A person can add a key for it here: {url}"
            ),
            "hostname": hostname,
            "path": path,
            "url": url,
        }),
    }
}

/// `no_service`, in place of an upstream auth failure on a request that
/// carried no credential (the upstream's status is kept), and for an
/// address-form request to a host the vault has nothing for, which is not
/// sent (403).
pub fn no_service<S>(
    status: StatusCode,
    hostname: &str,
    path: &str,
    vault_id: Option<&str>,
    session_id: Option<&str>,
) -> Response<ForwardBody<S>> {
    decided(Decision::NoCredential, {
        with_no_retry(json_error(
            status,
            no_service_json(hostname, path, vault_id, session_id),
        ))
    })
}

/// `not_in_session`: the vault has a service for this host and the session
/// does not include it. Names the service by id (never by label) and the
/// session's page, where a person adds it. `provider` is the service's app, absent for a
/// key.
pub fn not_in_session<S>(
    status: StatusCode,
    service_id: &str,
    provider: Option<&str>,
    hostname: &str,
    path: &str,
    vault_id: Option<&str>,
    session_id: Option<&str>,
) -> Response<ForwardBody<S>> {
    decided(Decision::NoCredential, {
        let (provider, app_name) = service_app(provider, hostname, path);
        let url = crate::links::session(session_id, vault_id);
        with_no_retry(json_error(
            status,
            serde_json::json!({
                "error": ERROR_NOT_IN_SESSION,
                "message": format!(
                    "{}, but this agent session does not include it. \
                     A person can add it on the session's page: {url}",
                    match app_name {
                        Some(app) => format!("The vault has {app} connected"),
                        None => format!("The vault has a service for {hostname}"),
                    }
                ),
                "provider": provider,
                "service_id": service_id,
                "url": url,
            }),
        ))
    })
}

/// The app a service is named by in an answer, as (the `provider` field,
/// the app's name): the service's own app, else the app that owns the host.
/// A key on a host no app owns has no name the gateway may say (the name a
/// person gave a service is never told to an agent), so its `provider` is
/// the host and the sentence names it by the host it serves.
fn service_app<'a>(
    provider: Option<&'a str>,
    hostname: &'a str,
    path: &str,
) -> (&'a str, Option<&'a str>) {
    match crate::links::app_for(provider, hostname, path) {
        Some((id, name)) => (id, Some(name)),
        None => (hostname, None),
    }
}

/// How a request that carried no credential ended. The answers that say
/// what became of the request ([`withheld`], [`credential_unavailable`])
/// read it, so each says what is true.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Uncredentialed {
    /// It went out without one and the upstream refused it. The answer
    /// keeps the upstream's status.
    Sent(StatusCode),
    /// It was not sent: the address form sends nothing the gateway adds no
    /// credential to. The answer is a 403.
    NotSent,
}

impl Uncredentialed {
    /// The status of the answer that replaces the request's.
    #[must_use]
    pub fn status(self) -> StatusCode {
        match self {
            Self::Sent(status) => status,
            Self::NotSent => StatusCode::FORBIDDEN,
        }
    }
}

/// The code of the answer for a service whose credential the vault's
/// permissions withhold.
#[must_use]
pub fn withheld_code(why: crate::connect::Withholding) -> &'static str {
    match why {
        crate::connect::Withholding::NotSet => ERROR_PERMISSION_NOT_SET,
        crate::connect::Withholding::Never => ERROR_PERMISSION_NEVER,
    }
}

/// `permission_not_set` and `permission_never`: the session lists a service
/// for this host and the vault's permissions withhold its credential (no
/// level is set, or the whole service is at never), so the request went out
/// without it, or was not sent (`request`). Never `no_service` (the vault
/// has it) and never
/// `not_in_session` (the session lists it): asking for it or adding it
/// again would change nothing. Names the service by id (never by label) and
/// links its page, where a person sets what agents may do with it.
/// `provider` is the service's app, absent for a key.
pub fn withheld<S>(
    request: Uncredentialed,
    why: crate::connect::Withholding,
    service_id: &str,
    provider: Option<&str>,
    hostname: &str,
    path: &str,
    vault_id: Option<&str>,
) -> Response<ForwardBody<S>> {
    decided(Decision::NoCredential, {
        let (provider, app_name) = service_app(provider, hostname, path);
        let url = crate::links::service(service_id, vault_id);
        let display_name = match app_name {
            Some(app) => app.to_string(),
            None => format!("A service for {hostname}"),
        };
        let message = match why {
            crate::connect::Withholding::NotSet => format!(
                "{display_name} is in this agent session, but what agents may do with it is not set. \
                 Ask your person to set it: {url}"
            ),
            crate::connect::Withholding::Never => format!(
                "{display_name} is in this agent session, but this vault is set to never give it to agents, \
                 so the call {}. Only your person can change that: {url}",
                match request {
                    Uncredentialed::Sent(_) => "went out without it",
                    Uncredentialed::NotSent => "was not sent",
                }
            ),
        };
        with_no_retry(json_error(
            request.status(),
            serde_json::json!({
                "error": withheld_code(why),
                "message": message,
                "provider": provider,
                "service_id": service_id,
                "url": url,
            }),
        ))
    })
}

/// The day an unclaimed account ends, as an answer says it: `22 Dec`, in
/// UTC. `None` for a moment no calendar holds.
fn ends_on(unclaimed_until_ms: i64) -> Option<String> {
    let day =
        time::OffsetDateTime::from_unix_timestamp(unclaimed_until_ms.div_euclid(1000)).ok()?;
    let month = day.month().to_string();
    Some(format!("{} {}", day.day(), &month[..3]))
}

/// How an answer about a host no service is named for calls it, as (the
/// `provider` field, the name in the sentence): the app that owns the host,
/// else the host for both.
fn host_app<'a>(hostname: &'a str, path: &str) -> (&'a str, &'a str) {
    apps::guidance_provider_for(hostname, path).unwrap_or((hostname, hostname))
}

/// The words of `claim_required` for the app or host `name`. They point at
/// `onecli status` for the claim link, which is never in an answer. An agent
/// with no CLI was given the link once, when it signed up.
fn claim_required_words(name: &str, unclaimed_until_ms: i64) -> String {
    let ends = ends_on(unclaimed_until_ms)
        .map(|day| format!(" It ends on {day}."))
        .unwrap_or_default();
    format!(
        "{name} is not connected yet: this OneCLI account waits for your person to claim it.{ends} \
         Run `onecli status` for the link, or send your person the one your sign-up gave you."
    )
}

/// The words of `claim_required` for a request, for a check: it says what
/// the real request would be told.
#[must_use]
pub fn claim_required_message(hostname: &str, path: &str, unclaimed_until_ms: i64) -> String {
    claim_required_words(host_app(hostname, path).1, unclaimed_until_ms)
}

/// 403 `claim_required`: the session's account waits for a person to claim
/// it, and the request would have carried no credential of the session's.
/// Nothing was sent. Shaped as `permission_not_set` is, without the service
/// and its link: there is no service, and no person to open a link.
pub fn claim_required<S>(
    hostname: &str,
    path: &str,
    unclaimed_until_ms: i64,
) -> Response<ForwardBody<S>> {
    decided(Decision::ClaimRequired, {
        let (provider, name) = host_app(hostname, path);
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": ERROR_CLAIM_REQUIRED,
                "message": claim_required_words(name, unclaimed_until_ms),
                "provider": provider,
            }),
        ))
    })
}

/// 429 `unclaimed_rate_limited`: the session's account waits for a person to
/// claim it, and it has sent all the calls it may in this hour. Nothing was
/// sent.
pub fn unclaimed_rate_limited<S>(
    hostname: &str,
    path: &str,
    limit: u64,
    retry_after_secs: u64,
) -> Response<ForwardBody<S>> {
    decided(Decision::Throttled, {
        let mut resp = json_error(
            StatusCode::TOO_MANY_REQUESTS,
            serde_json::json!({
                "error": ERROR_UNCLAIMED_RATE_LIMITED,
                "message": format!(
                    "This OneCLI account waits for your person to claim it, and until then it sends {limit} calls an hour. \
                     Wait, then try again. Run `onecli status` for the link, or send your person the one your sign-up gave you."
                ),
                "provider": host_app(hostname, path).0,
            }),
        );
        if let Ok(val) = HeaderValue::try_from(retry_after_secs.to_string()) {
            resp.headers_mut().insert("retry-after", val);
        }
        resp
    })
}

/// JSON error response when the session HAS a secret for this host but its
/// value could not be produced (a decrypt failure, an unresolved 1Password
/// reference), so the request went out without it, or was not sent
/// (`request`). Never `not_in_session`: telling the agent to ask for a key
/// it already holds sends its person to the wrong fix. Links the service's
/// page, where the value is entered again.
pub fn credential_unavailable<S>(
    request: Uncredentialed,
    service_id: &str,
    hostname: &str,
    path: &str,
    vault_id: Option<&str>,
) -> Response<ForwardBody<S>> {
    decided(Decision::NoCredential, {
        let (provider, display_name) =
            apps::guidance_provider_for(hostname, path).unwrap_or((hostname, hostname));
        let url = crate::links::service(service_id, vault_id);
        let became = match request {
            Uncredentialed::Sent(_) => "sent without it",
            Uncredentialed::NotSent => "not sent",
        };
        with_no_retry(json_error(
            request.status(),
            serde_json::json!({
                "error": ERROR_CREDENTIAL_UNAVAILABLE,
                "message": format!("This agent session has a {display_name} key in OneCLI, but its stored value could not be read, so the request was {became}. Ask your person to enter the key again: {url}"),
                "provider": provider,
                "service_id": service_id,
                "url": url,
            }),
        ))
    })
}

/// The body of `service_not_found`: the id the request names is not one of
/// the session's services for this host.
fn service_not_found_json(
    service_id: &str,
    services: &[crate::connect::ServiceChoice],
) -> serde_json::Value {
    serde_json::json!({
        "error": ERROR_SERVICE_NOT_FOUND,
        "message": format!("Service '{service_id}' is not in this agent session, or has been removed. Choose from the services listed."),
        "services": services,
        "header": crate::connect::SERVICE_ID_HEADER,
    })
}

/// 404 Not Found: the named service is not one of the session's.
pub fn service_not_found<S>(
    service_id: &str,
    services: &[crate::connect::ServiceChoice],
) -> Response<ForwardBody<S>> {
    with_no_retry(json_error(
        StatusCode::NOT_FOUND,
        service_not_found_json(service_id, services),
    ))
}

/// 404 Not Found: the named service is not one of the session's (axum body).
pub fn service_not_found_axum(
    service_id: &str,
    services: &[crate::connect::ServiceChoice],
) -> Response<axum::body::Body> {
    with_no_retry(json_error_axum(
        StatusCode::NOT_FOUND,
        service_not_found_json(service_id, services),
    ))
}

/// Build the shared JSON body for a host-gated service mismatch.
///
/// `services` are the session's OWN services that refused the
/// request because it went to a host other than the one each credential is
/// bound to (`ServiceChoice::host`). The message is written for the agent
/// that will read it: it names the bound host and, when there is exactly one,
/// spells out the corrected URL so the fix is a copy-paste. A connection with
/// no bound host at all (fail-closed) is told to reconnect rather than guess.
///
/// Every choice is of ONE provider: a host-gated suffix (`*.my.salesforce.com`,
/// `*.snowflakecomputing.com`, `*.jfrog.io`) belongs to exactly one provider
/// in the registry, and only connections matching the request host's suffix
/// reach resolution. `provider`/`display` are therefore taken from the first
/// choice and describe the whole set.
fn service_host_mismatch_json(
    requested_host: &str,
    path: &str,
    services: &[crate::connect::ServiceChoice],
) -> serde_json::Value {
    let hdr = crate::connect::SERVICE_ID_HEADER;
    let provider = services.first().map(|c| c.provider.as_str());
    let display = services
        .first()
        .and_then(|c| c.display_name)
        .or(provider)
        .unwrap_or("This app");
    // Distinct bound hosts, first-seen order: two accounts on the same org
    // (e.g. two Salesforce users of one instance) share a host, and the fix
    // for the agent is the same URL either way.
    let mut bound: Vec<&str> = Vec::new();
    for host in services.iter().filter_map(|c| c.host.as_deref()) {
        if !bound.contains(&host) {
            bound.push(host);
        }
    }

    // A request to an alias host often carries a path the bound host does not
    // inject on either (login.salesforce.com/services/oauth2/userinfo): say
    // which API surface carries the credential so the retry is not a second
    // uncredentialed miss.
    let path_note = provider
        .and_then(apps::bound_host_path_prefix)
        .filter(|prefix| !path.starts_with(prefix))
        .map(|prefix| format!(" Credentials are only injected on {prefix}* paths."))
        .unwrap_or_default();

    let message = match bound.as_slice() {
        [] => format!(
            "{display} is in this session, but the service stores no bound host, so credentials cannot be injected for {requested_host}. \
             Ask your person to reconnect {display} in OneCLI, then retry."
        ),
        [host] if !path_note.is_empty() => format!(
            "Your {display} service is bound to {host}, but this request went to {requested_host}. \
             Send your API requests to https://{host} instead.{path_note}"
        ),
        [host] => format!(
            "Your {display} service is bound to {host}, but this request went to {requested_host}. \
             Credentials are only injected on the bound host. Re-send the same request to https://{host}{path}"
        ),
        many => format!(
            "Your {display} services are bound to {}, but this request went to {requested_host}. \
             Credentials are only injected on a service's bound host. Re-send the same request to the host of the account you mean, \
             and name that account with the {hdr} header.{path_note}",
            many.join(", ")
        ),
    };

    serde_json::json!({
        "error": ERROR_SERVICE_HOST_MISMATCH,
        "message": message,
        "requested_host": requested_host,
        "provider": provider,
        "services": services,
        "header": hdr,
    })
}

/// 421 Misdirected Request: the request went to a host none of the session's
/// services is bound to. Same code as the deprecated-host hint
/// (`hints.rs`): the URL is wrong for this credential, not the credential for
/// this URL. Non-retryable: an unchanged retry cannot succeed.
pub fn service_host_mismatch<S>(
    requested_host: &str,
    path: &str,
    services: &[crate::connect::ServiceChoice],
) -> Response<ForwardBody<S>> {
    decided(Decision::DestinationRefused, {
        with_no_retry(json_error(
            StatusCode::MISDIRECTED_REQUEST,
            service_host_mismatch_json(requested_host, path, services),
        ))
    })
}

/// 421 Misdirected Request: host-gated service mismatch (axum body).
pub fn service_host_mismatch_axum(
    requested_host: &str,
    path: &str,
    services: &[crate::connect::ServiceChoice],
) -> Response<axum::body::Body> {
    decided(Decision::DestinationRefused, {
        with_no_retry(json_error_axum(
            StatusCode::MISDIRECTED_REQUEST,
            service_host_mismatch_json(requested_host, path, services),
        ))
    })
}

/// The body for a connection whose refresh token its provider refused. Shared
/// by the MITM and plain-HTTP wrappers below so the two cannot drift.
///
/// 401: the stored authorization is no longer valid, which is what an agent's
/// HTTP client expects. `url` reopens the dashboard's reconnect flow
/// for exactly this account (`reconnect=<id>`), so the user re-authorizes it in
/// place and the account keeps its agents and rules.
fn service_needs_reconnect_json(
    connection: &crate::connect::ServiceChoice,
    workspace_id: Option<&str>,
) -> serde_json::Value {
    let display = connection
        .display_name
        .unwrap_or(connection.provider.as_str());
    // The id is a stored value, so it is encoded.
    let url = crate::links::reconnect(&connection.id, workspace_id);
    let account = connection
        .label
        .as_deref()
        .map(|l| format!(" ({l})"))
        .unwrap_or_default();
    serde_json::json!({
        "error": ERROR_SERVICE_NEEDS_RECONNECT,
        "message": format!(
            "The {display} service{account} has expired and must be reconnected: \
             {display} rejected its saved login, so OneCLI did not send this request. \
             Ask your person to open this URL to reconnect it, then retry: {url}"
        ),
        "provider": connection.provider,
        "service_id": connection.id,
        "url": url,
    })
}

/// 401: the connection must be reconnected (MITM body).
pub fn service_needs_reconnect<S>(
    connection: &crate::connect::ServiceChoice,
    workspace_id: Option<&str>,
) -> Response<ForwardBody<S>> {
    decided(Decision::NoCredential, {
        with_no_retry(json_error(
            StatusCode::UNAUTHORIZED,
            service_needs_reconnect_json(connection, workspace_id),
        ))
    })
}

/// 401 for a git request whose custom key the server rejected, answered
/// with [`ERROR_SERVICE_NEEDS_RECONNECT`]: only a person entering a new
/// key fixes it. It goes only to git, which shows its words and link
/// (`git_answer`). A vault's key links its page, as
/// [`credential_unavailable`] does: a key has no sign-in to reconnect. A key
/// the organization shares is replaced in the organization's shared
/// services, which a vault link does not open, so its answer says where in
/// words.
pub fn key_needs_replacing<S>(
    key: &inject::secret_choice::SecretRef,
    vault_id: Option<&str>,
) -> Response<ForwardBody<S>> {
    let label = inject::secret_choice::display_label(&key.name);
    let said = format!(
        "The custom key \"{label}\" needs a new value: the server rejected it, so \
         this request did nothing."
    );
    let body = if key.scope == "organization" {
        serde_json::json!({
            "error": ERROR_SERVICE_NEEDS_RECONNECT,
            "message": format!(
                "{said} Your organization shares it: ask your person to replace it \
                 in the organization's shared services, then retry."
            ),
            "provider": crate::connect::CUSTOM_PROVIDER,
            "service_id": key.id,
        })
    } else {
        let url = crate::links::service(&key.id, vault_id);
        serde_json::json!({
            "error": ERROR_SERVICE_NEEDS_RECONNECT,
            "message": format!(
                "{said} Ask your person to enter a new one here, then retry: {url}"
            ),
            "provider": crate::connect::CUSTOM_PROVIDER,
            "service_id": key.id,
            "url": url,
        })
    };
    decided(
        Decision::NoCredential,
        with_no_retry(json_error(StatusCode::UNAUTHORIZED, body)),
    )
}

/// The `https://` form of a refused plain request: scheme, host, port and
/// path only. The query is dropped on purpose, it can hold a key. The
/// default http port goes with the scheme; any other port is kept.
fn https_url_of(authority: &str, path_and_query: &str) -> String {
    let host = authority.strip_suffix(":80").unwrap_or(authority);
    let path = path_and_query.split('?').next().unwrap_or("");
    let path = if path.is_empty() { "/" } else { path };
    format!("https://{host}{path}")
}

/// The body of a cleartext refusal. Names the host and the https
/// form, never which credential was held back or why it was missing.
fn cleartext_refused_json(
    hostname: &str,
    authority: &str,
    path_and_query: &str,
) -> serde_json::Value {
    serde_json::json!({
        "error": ERROR_CLEARTEXT_REFUSED,
        "message": format!(
            "OneCLI does not send credentials over plain HTTP. Retry over HTTPS, or ask the person who owns the credential for {hostname} to allow plain HTTP for it."
        ),
        "host": hostname,
        "https_url": https_url_of(authority, path_and_query),
    })
}

/// 403: the request was plain `http://` and would have carried a credential
/// not allowed over clear text (axum body). Not retryable as is.
pub fn cleartext_refused_axum(
    hostname: &str,
    authority: &str,
    path_and_query: &str,
) -> Response<axum::body::Body> {
    decided(Decision::Blocked, {
        with_no_retry(json_error_axum(
            StatusCode::FORBIDDEN,
            cleartext_refused_json(hostname, authority, path_and_query),
        ))
    })
}

/// 401: the connection must be reconnected (axum body).
pub fn service_needs_reconnect_axum(
    connection: &crate::connect::ServiceChoice,
    workspace_id: Option<&str>,
) -> Response<axum::body::Body> {
    decided(Decision::NoCredential, {
        with_no_retry(json_error_axum(
            StatusCode::UNAUTHORIZED,
            service_needs_reconnect_json(connection, workspace_id),
        ))
    })
}

/// 403: a GitHub organization refused the connection's token (not approved,
/// or not authorized for its SSO). Replaces GitHub's own body, whose SSO link
/// changes on every call and reads as "retry with this link". Non-retryable:
/// only the user and the organization's owners can change the outcome.
pub fn github_org_access_required<S>(
    refusal: &crate::github_org_access::OrgRefusal,
    workspace_id: Option<&str>,
) -> Response<ForwardBody<S>> {
    let url = crate::links::github_org_access(&refusal.org, workspace_id);
    with_no_retry(json_error(
        StatusCode::FORBIDDEN,
        serde_json::json!({
            "error": crate::github_org_access::ERROR_CODE,
            "message": crate::github_org_access::message(refusal, &url),
            "provider": crate::github_org_access::GITHUB_OAUTH_PROVIDER,
            "org": refusal.org,
            "reason": refusal.reason.as_str(),
            "url": url,
        }),
    ))
}

/// 403: a WebSocket upgrade to `host` would have carried a stored AWS
/// credential ([`ERROR_WEBSOCKET_SIGNING_UNSUPPORTED`]). Names the host only:
/// an upgrade's path and query can hold a token. Not retryable as is.
pub fn websocket_signing_unsupported<S>(host: &str) -> Response<ForwardBody<S>> {
    decided(
        Decision::Blocked,
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": ERROR_WEBSOCKET_SIGNING_UNSUPPORTED,
                "message": format!(
                    "OneCLI does not sign WebSocket handshakes with AWS credentials, so it did not open this WebSocket to {host}: it would have carried your session's AWS credential. Use the service's HTTP API instead, where OneCLI signs each request."
                ),
                "host": host,
            }),
        )),
    )
}

/// 502 Bad Gateway — rule resolution failed mid-session.
pub fn resolution_failed<S>() -> Response<ForwardBody<S>> {
    json_error(
        StatusCode::BAD_GATEWAY,
        serde_json::json!({
            "error": "resolution_failed",
            "message": "OneCLI gateway failed to resolve rules for this request.",
        }),
    )
}

/// 502 Bad Gateway: the request never reached the upstream (DNS, connect,
/// or TLS failure). Named for what happened, so an agent that called a host
/// that does not exist (`api.snowflake.com`) learns THAT, instead of reading
/// a rule-resolution failure as "the gateway is broken" or "not connected".
pub fn upstream_unreachable<S>(host: &str) -> Response<ForwardBody<S>> {
    json_error(
        StatusCode::BAD_GATEWAY,
        serde_json::json!({
            "error": "upstream_unreachable",
            "message": format!(
                "Could not reach {host} (DNS, connection, or TLS failure). Check the hostname: \
                 it may not exist. This is not a credential or connection problem."
            ),
            "host": host,
        }),
    )
}

/// 502 Bad Gateway: the upstream took the connection and then closed it
/// before the TLS handshake finished. The host exists and answers, so the
/// agent is told that, where [`upstream_unreachable`] would send it to check
/// the hostname.
pub fn upstream_closed_handshake<S>(host: &str) -> Response<ForwardBody<S>> {
    json_error(
        StatusCode::BAD_GATEWAY,
        serde_json::json!({
            "error": "upstream_unreachable",
            "message": format!(
                "Reached {host}, but it closed the connection during the TLS handshake. The \
                 host exists and accepts connections, so this is not a hostname or credential \
                 problem: the host, or a device in front of it, refused the gateway's handshake."
            ),
            "host": host,
        }),
    )
}

/// 502 Bad Gateway: the commit could not be stamped with the agent's
/// trailer (its body could not be read, or is over the size the gateway
/// buffers), so nothing was sent. Forwarding it unstamped or cut short would
/// write a commit the agent did not ask for.
pub fn commit_trailer_failed<S>() -> Response<ForwardBody<S>> {
    decided(Decision::Blocked, {
        json_error(
            StatusCode::BAD_GATEWAY,
            serde_json::json!({
                "error": "commit_trailer_failed",
                "message": "OneCLI could not read this commit's body to add the agent's trailer, \
                            so the request was not sent. Bodies over 10 MB are not supported.",
            }),
        )
    })
}

/// 403 Forbidden: the destination resolved to a non-public address the
/// operator has not allowed, or to one of the gateway's own data stores,
/// which no setting opens (see `crate::egress`). Nothing was sent upstream.
pub fn destination_not_allowed<S>(
    refused: &crate::egress::DestinationNotAllowed,
) -> Response<ForwardBody<S>> {
    let host = &refused.host;
    let message = if refused.own_store {
        format!(
            "OneCLI gateway refused to connect to {host}: it is the gateway's own database or \
             cache, which is never a destination."
        )
    } else {
        format!(
            "OneCLI gateway refused to connect to {host}: it resolves to a private, \
             loopback, or link-local address. Operators can allow internal destinations \
             with {}.",
            crate::egress::ALLOW_ENV
        )
    };
    decided(Decision::DestinationRefused, {
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": "destination_not_allowed",
                "message": message,
                "host": host,
            }),
        ))
    })
}

/// 504 Gateway Timeout: the name lookup for the destination did not answer in
/// time (see `crate::egress::LOOKUP_TIMEOUT`). Nothing was sent upstream.
///
/// The body names the host and nothing else of the request. Not marked
/// non-retryable, unlike [`upstream_timeout`]: nothing left the gateway, so
/// sending the request again cannot repeat an operation.
pub fn destination_lookup_timeout<S>(host: &str) -> Response<ForwardBody<S>> {
    decided(Decision::DestinationRefused, {
        json_error(
            StatusCode::GATEWAY_TIMEOUT,
            serde_json::json!({
                "error": ERROR_DESTINATION_LOOKUP_TIMEOUT,
                "message": format!(
                    "OneCLI gateway could not look up {host} in time, so the request was not sent. \
                     It is safe to send it again."
                ),
                "host": host,
            }),
        )
    })
}

/// The answer for a request the destination guard did not let go on.
pub fn guard_refusal<S>(refusal: &crate::egress::GuardRefusal) -> Response<ForwardBody<S>> {
    match refusal {
        crate::egress::GuardRefusal::NotAllowed(refused) => destination_not_allowed(refused),
        crate::egress::GuardRefusal::LookupTimedOut(timed_out) => {
            destination_lookup_timeout(&timed_out.host)
        }
    }
}

/// 504 Gateway Timeout — upstream accepted the request but never returned
/// response headers within the gateway's bound.
///
/// Sanitized on purpose: the stable `upstream_timeout` identifier is all a
/// client gets. The URL, the `reqwest` error and any transport detail stay in
/// the server-side log, since the request that stalled is exactly the kind
/// that carries an injected credential in its headers.
///
/// Marked non-retryable. A stalled request may still have been executed
/// upstream, so the honest signal is "outcome unknown, do not replay", not a
/// cue to send it again.
pub fn upstream_timeout<S>() -> Response<ForwardBody<S>> {
    with_no_retry(json_error(
        StatusCode::GATEWAY_TIMEOUT,
        serde_json::json!({
            "error": "upstream_timeout",
            "message": "OneCLI gateway timed out waiting for upstream response headers. \
                        The request was not retried. The upstream may or may not have processed it.",
        }),
    ))
}

/// 401 Unauthorized: a request inside a connection that was accepted, whose
/// agent session has since ended or run out. The decision header is the one
/// a new connection's 407 carries, and the connection is closed, so the next
/// attempt meets that 407. Not a 407 here: inside a tunnel this answer comes
/// from the far end of it, where a proxy's status means nothing to a client.
pub fn session_over<S>() -> Response<ForwardBody<S>> {
    decided(Decision::Unauthenticated, {
        let mut resp = with_no_retry(json_error(
            StatusCode::UNAUTHORIZED,
            serde_json::json!({
                "error": ERROR_SESSION_OVER,
                "message": "This agent session has ended or run out. Nothing was sent. \
                            Do not retry with this token: ask your person to start a new session.",
            }),
        ));
        resp.headers_mut()
            .insert(hyper::header::CONNECTION, HeaderValue::from_static("close"));
        resp
    })
}

/// The `error` of [`session_over`].
pub const ERROR_SESSION_OVER: &str = "session_over";

/// 401 Unauthorized: a request inside a connection that was accepted, whose
/// agent session is paused: what started it cannot use its vault now. Not
/// [`session_over`]: the session works again when its starter can, and an
/// agent told "over" stops for good. The code and the words are the
/// API's for the same token. The connection is closed, as for
/// [`session_over`].
pub fn session_paused<S>() -> Response<ForwardBody<S>> {
    decided(Decision::Unauthenticated, {
        let mut resp = with_no_retry(json_error(
            StatusCode::UNAUTHORIZED,
            serde_json::json!({
                "error": ERROR_SESSION_PAUSED,
                "message": SESSION_PAUSED_MESSAGE,
            }),
        ));
        resp.headers_mut()
            .insert(hyper::header::CONNECTION, HeaderValue::from_static("close"));
        resp
    })
}

/// The `error` of [`session_paused`].
pub const ERROR_SESSION_PAUSED: &str = "session_paused";

/// What a paused session is told, with what its door did about it in the
/// middle (`"Nothing was sent."`). One text for every starter: an agent is
/// not told whether a person or an identity is behind its session. Every
/// door builds its text here, so the words around the middle are written
/// once.
#[macro_export]
macro_rules! session_paused_text {
    ($what_happened:literal) => {
        concat!(
            "This agent session is paused: what started it cannot use its vault now. ",
            $what_happened,
            " It works again when it can. Tell your person."
        )
    };
}

/// What a paused session is told on the HTTP doors.
pub const SESSION_PAUSED_MESSAGE: &str = session_paused_text!("Nothing was sent.");

/// The answer for a session that stopped inside a connection already open.
pub fn session_stopped<S>(why: crate::connect::Stopped) -> Response<ForwardBody<S>> {
    match why {
        crate::connect::Stopped::Over => session_over(),
        crate::connect::Stopped::Paused => session_paused(),
    }
}

/// 403 Forbidden: a held request was approved, and what it was held with no
/// longer holds (the session no longer lists the service, or the vault's
/// permissions now refuse the request). Nothing was sent.
pub fn approval_no_longer_valid<S>(approval_id: &str) -> Response<ForwardBody<S>> {
    decided(Decision::Blocked, {
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": ERROR_APPROVAL_NO_LONGER_VALID,
                "message": "This request was approved, but while it waited the agent session \
                            lost the service it uses, a person reconnected that service or \
                            replaced its key, or the vault's permissions changed to \
                            refuse it. Nothing was sent. Do not send it again on your own: run \
                            `onecli check` to see what the call would do now, and tell your \
                            person.",
                "approval_id": approval_id,
            }),
        ))
    })
}

/// The `error` of [`approval_no_longer_valid`].
pub const ERROR_APPROVAL_NO_LONGER_VALID: &str = "approval_no_longer_valid";

/// The gateway's own refusal of an approved kept call, for an agent whose
/// organization had no room left to keep the refusal's body
/// (`approval::kept::ORG_BYTES_MAX`, `STORE_BYTES_MAX`): the `status` it was
/// refused with and the `code` that names why, as they were, and the body's
/// other details gone. So a call a rate limit refused still reads 429
/// `rate_limited`, and one whose service must be connected again still
/// reads that.
pub fn approved_call_refused<S>(
    approval_id: &str,
    status: StatusCode,
    code: &str,
) -> Response<ForwardBody<S>> {
    about_approval(
        approval_id,
        json_error(
            status,
            serde_json::json!({
                "error": code,
                "message": "This call was approved, and OneCLI answered it with this error \
                            instead of a service's answer. OneCLI kept the error's code and \
                            status and not its other details: your organization's kept calls \
                            already held as much as they may. Run `onecli check` to see what \
                            the call would do now.",
                "approval_id": approval_id,
            }),
        ),
    )
}

/// The reason an open WebSocket is closed with (1008) when a new upgrade
/// would no longer be let through with the services it carries: one was
/// taken out of the session, deleted, turned off or set to never, or the
/// rules or permissions now block it or ask for approval.
pub const ERROR_SERVICE_NO_LONGER_ALLOWED: &str = "service_no_longer_allowed";

/// 403 Forbidden with automatic retries disabled; a new user request needs fresh approval.
/// The outcome applies only to the held request, not future user-directed requests.
pub fn manual_approval_denied<S>(
    approval_id: &str,
    outcome: Rejection,
) -> Response<ForwardBody<S>> {
    decided(Decision::Blocked, {
        let (reason, description) = match outcome {
            Rejection::Declined => ("declined", "The reviewer declined this approval request."),
            Rejection::Expired => ("expired", "This approval request expired without approval."),
        };
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": "manual_approval_denied",
                "reason": reason,
                "message": format!(
                    "{description} The request was not forwarded to the service. \
                     This outcome applies only to this request, not a permanent policy block. \
                     Do not automatically retry or bypass approval. If your person asks for edits, \
                     revise the draft without sending. When your person explicitly asks to send or \
                     try again, submit a new request through the same gateway, even if the content \
                     is unchanged. If this was one of several similar requests (a list or a batch), \
                     resend ALL the remaining ones together, in parallel, with a new X-OneCLI-Batch \
                     id, so they share one approval card: never one at a time, waiting on each. \
                     The new request requires fresh approval before it can execute."
                ),
                "approval_id": approval_id,
            }),
        ))
    })
}

/// 403 Forbidden: nobody answered a call that waited on its connection
/// before its time ran out (`approval::APPROVAL_TIMEOUT_SECS`). The code
/// and the reason of [`manual_approval_denied`] for a request that expired,
/// with the link of the page where a person answers (`url`).
///
/// A call that is held is not kept: its request is gone with its
/// connection, so the person answers the next send while it waits. The
/// agent is told to bring its person there first, since each send asks
/// them anew, and what would make the next send stop at once instead
/// ([`Held`]): only what is true of this call.
pub fn approval_wait_expired<S>(
    approval_id: &str,
    url: &str,
    held: Held,
) -> Response<ForwardBody<S>> {
    let (why, next) = match held {
        Held::OutsideARun => (
            "OneCLI could not keep this call",
            "Run with `onecli exec -- <command>`, such a call does not wait: it stops at \
             once, your person approves the whole command on that page, and you run the \
             command again. Sent as it was, it waits up to 3 minutes for their answer again.",
        ),
        Held::InARun => (
            "OneCLI could not keep this call",
            "Sent as it was, it waits up to 3 minutes for their answer again.",
        ),
        Held::Asked => (
            "It was sent with `X-OneCLI-Keep: false`, so OneCLI did not keep it",
            "Sent with the header again, it waits up to 3 minutes for their answer again.",
        ),
        Held::SecretRead => (
            "Its answer carries a secret, so OneCLI does not keep it",
            "Only this one request can be approved, not its command, also under \
             `onecli exec`. Sent again, it waits up to 3 minutes for their answer again.",
        ),
    };
    decided(Decision::Blocked, {
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": "manual_approval_denied",
                "reason": "expired",
                "message": format!(
                    "Nobody answered this approval request in time, so the request was not \
                     sent. It was not refused. {why}: it waited on its connection, and the \
                     request is gone now. Tell your person and give them this link. {next} \
                     Do not send it again before your person knows: each send asks them \
                     anew. {url}"
                ),
                "approval_id": approval_id,
                "url": url,
            }),
        ))
    })
}

/// Why a call waited on its connection, which decides what its agent is
/// told when nobody answered ([`approval_wait_expired`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Held {
    /// OneCLI could not keep it, and no run of a command made it: run with
    /// `onecli exec`, it stops at once for its command's approval.
    OutsideARun,
    /// A run of a command made it (`onecli exec`), and it waited all the
    /// same: the store had no room for even its card, or it goes out with
    /// no credential of its session, so it has no command to approve.
    InARun,
    /// Its agent asked for it (`X-OneCLI-Keep: false`).
    Asked,
    /// Its answer carries a secret: it is never kept, and it belongs to no
    /// command.
    SecretRead,
}

impl Held {
    /// Why a call that is about to wait on its connection does: its answer
    /// carries a secret (`secret_read`), its agent `asked`, or neither, in
    /// a run of a command or outside one (`in_a_run`). The first that
    /// holds, since a secret read waits whatever its agent asked.
    #[must_use]
    pub fn of(secret_read: bool, asked: bool, in_a_run: bool) -> Self {
        match (secret_read, asked, in_a_run) {
            (true, _, _) => Self::SecretRead,
            (false, true, _) => Self::Asked,
            (false, false, true) => Self::InARun,
            (false, false, false) => Self::OutsideARun,
        }
    }
}

/// The header that names the approval an answer is about: on the answer to
/// a call the gateway kept, and on that call's own answer once it was sent.
/// Only the gateway sets it (an upstream's is dropped).
pub const APPROVAL_ID_HEADER: &str = "x-onecli-approval-id";

/// Name the approval `resp` is about in [`APPROVAL_ID_HEADER`].
pub fn about_approval<B>(approval_id: &str, mut resp: Response<B>) -> Response<B> {
    // An id the gateway made is always a header value. One that is not
    // goes unnamed rather than failing the answer.
    if let Ok(value) = HeaderValue::from_str(approval_id) {
        resp.headers_mut().insert(APPROVAL_ID_HEADER, value);
    }
    resp
}

/// The `error` of [`approval_pending`].
pub const ERROR_APPROVAL_PENDING: &str = "approval_pending";

/// What a call that stopped for a person, and has no outcome yet, waits
/// for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Waits {
    /// A person has not answered. The gateway kept the call.
    ForAPerson,
    /// A person approved it, and the gateway is sending it.
    ToBeSent,
    /// A person has not answered, and the gateway did not keep the call:
    /// they approve its whole command, and its agent runs that again.
    ForItsCommand,
}

/// 403 Forbidden: the call stopped for a person, and has no outcome yet. It
/// needs a person's approval, or it has it and is being sent (`waits`).
/// Answered at once instead of holding the connection: the gateway sends a
/// call it kept itself when a person approves, and the agent collects the
/// answer. A call it did not keep is sent by its command, run again. The
/// message of a call a person has yet to answer ends with the link, so a
/// client that shows only the message still shows it whole.
pub fn approval_pending<S>(
    approval_id: &str,
    url: &str,
    expires_at: u64,
    waits: Waits,
) -> Response<ForwardBody<S>> {
    let message = match waits {
        Waits::ForAPerson => format!(
            "A person must approve this call before it is sent. Nothing was sent yet: OneCLI \
             kept the call and sends it itself, once, as soon as they approve. To get the \
             service's answer, run `onecli approvals wait {approval_id}`: it waits for your \
             person. Or send the very same call again once they have approved, by running the \
             same command again. Do not send it in another form: a changed call needs a new \
             approval. A command run with `onecli exec -- <command>` can be approved whole: \
             your person picks \"Approve the command\" on the page, nothing is sent, and you \
             run the same command again: its calls then go through without asking. Give your \
             person this link to approve it: {url}"
        ),
        Waits::ToBeSent => format!(
            "Your person approved this call, and OneCLI is sending it now. To get the \
             service's answer, run `onecli approvals wait {approval_id}`, or send the very \
             same call again in a few seconds. Do not send it in another form: a changed \
             call needs a new approval."
        ),
        Waits::ForItsCommand => format!(
            "A person must approve this before it is sent. Nothing was sent, and OneCLI could \
             not keep this call (it is over 1 MiB, or of a kind OneCLI does not keep), so \
             OneCLI will not send it for you. Your person approves the whole command on the \
             page, with \"Approve the command\". When they have, run the same command again: \
             its calls then go through without asking. `onecli approvals wait {approval_id}` \
             waits for their answer. Give your person this link to approve it: {url}"
        ),
    };
    decided(Decision::NeedsApproval, {
        about_approval(
            approval_id,
            with_no_retry(json_error(
                StatusCode::FORBIDDEN,
                serde_json::json!({
                    "error": ERROR_APPROVAL_PENDING,
                    "message": message,
                    "approval_id": approval_id,
                    "url": url,
                    "expires_at": approval::format_unix_ts(expires_at),
                }),
            )),
        )
    })
}

/// The `error` of [`too_many_pending_approvals`].
pub const ERROR_TOO_MANY_PENDING_APPROVALS: &str = "too_many_pending_approvals";

/// 429 Too Many Requests: the session, or its vault, already has as many
/// kept calls waiting as it may. This one was not kept and nothing was sent.
pub fn too_many_pending_approvals<S>(url: &str) -> Response<ForwardBody<S>> {
    decided(Decision::NeedsApproval, {
        with_no_retry(json_error(
            StatusCode::TOO_MANY_REQUESTS,
            serde_json::json!({
                "error": ERROR_TOO_MANY_PENDING_APPROVALS,
                "message": format!(
                    "Too many calls are waiting for approval ({} for one agent session, {} \
                     for one vault), so this one was not kept and nothing was sent. Run \
                     `onecli approvals` to see the ones of this session, and cancel what you \
                     no longer need with `onecli approvals cancel <id>`. Send this call again \
                     once some are answered. Your person answers them here: {url}",
                    approval::kept::SESSION_MAX,
                    approval::kept::VAULT_MAX,
                ),
                "url": url,
            }),
        ))
    })
}

/// The `error` of [`approval_cancelled`].
pub const ERROR_APPROVAL_CANCELLED: &str = "approval_cancelled";

/// 403 Forbidden: the agent withdrew this kept call (a cancel, or a newer
/// call that replaced it) before a person answered. Nothing was sent. No
/// decision header: nothing refused it.
pub fn approval_cancelled<S>(approval_id: &str) -> Response<ForwardBody<S>> {
    about_approval(
        approval_id,
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": ERROR_APPROVAL_CANCELLED,
                "message": "This call was cancelled before a person answered it, so nothing \
                            was sent. Send it again only if you still need it: it will ask \
                            for a new approval.",
                "approval_id": approval_id,
            }),
        )),
    )
}

/// The `error` of [`approval_result_unknown`].
pub const ERROR_APPROVAL_RESULT_UNKNOWN: &str = "approval_result_unknown";

/// 403 Forbidden: the kept call was approved and sent, and no answer came
/// back (the connection broke, the answer did not come in time, or the
/// gateway that was sending it stopped). It may have run, so it is never
/// sent again unasked.
///
/// Not a 5xx, though the trouble is upstream of the agent: a client that
/// sends a 5xx again by itself (the AWS SDKs do, whatever
/// `x-should-retry` says) would never show this answer. Its second send is
/// a new call, so its agent would read "approval pending" and ask its
/// person to approve a call that may have run already.
pub fn approval_result_unknown<S>(approval_id: &str) -> Response<ForwardBody<S>> {
    about_approval(
        approval_id,
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": ERROR_APPROVAL_RESULT_UNKNOWN,
                "message": "This call was approved and sent, but no answer came back, so it \
                            may or may not have run. Do not send it again before you have \
                            checked the service.",
                "approval_id": approval_id,
            }),
        )),
    )
}

/// The `error` of [`approval_answer_too_large`].
pub const ERROR_APPROVAL_ANSWER_TOO_LARGE: &str = "approval_answer_too_large";

/// 403 Forbidden: the kept call was approved and sent, and the body of the
/// service's answer was not kept: it was more than the gateway keeps of one
/// answer, or its organization or the store had no room left for it
/// (`approval::kept::ORG_BYTES_MAX`, `STORE_BYTES_MAX`). Its status is told,
/// its body is gone.
/// The call ran. Not a 5xx, for the reason [`approval_result_unknown`] is
/// not one.
pub fn approval_answer_too_large<S>(approval_id: &str, status: u16) -> Response<ForwardBody<S>> {
    about_approval(
        approval_id,
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": ERROR_APPROVAL_ANSWER_TOO_LARGE,
                "message": format!(
                    "This call was approved and sent, and the service answered with status \
                     {status}. OneCLI did not keep the answer's body: it was larger than \
                     1 MiB, or your organization's kept calls already held as much as they \
                     may. The call ran: if it changed anything, do not send it again. To \
                     read an answer that was not kept, run the read's command again with \
                     `onecli exec -- <command>` and ask your person to approve the whole \
                     command: its calls then go straight to the service, and the answer \
                     comes to you whole. Or send the read with the header \
                     `X-OneCLI-Keep: false`: that call is not kept, it waits on its \
                     connection until your person approves it."
                ),
                "approval_id": approval_id,
                "status": status,
            }),
        )),
    )
}

/// 503 Service Unavailable — the gateway is shutting down while this request
/// was held for manual approval.
///
/// Deliberately not the 403 a denial produces: nobody decided anything here,
/// and an agent that reads a restart as a policy denial will stop retrying
/// something it was never refused. Retryable on purpose — the replacement
/// instance can serve it.
pub fn gateway_restarting<S>(approval_id: &str) -> Response<ForwardBody<S>> {
    decided(Decision::NeedsApproval, {
        let mut resp = json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            serde_json::json!({
                "error": "gateway_restarting",
                "message": "OneCLI gateway is restarting and released this request \
                            before it was reviewed. Retry it.",
                "approval_id": approval_id,
            }),
        );
        resp.headers_mut()
            .insert("retry-after", HeaderValue::from_static("1"));
        resp
    })
}

/// 403 Forbidden: the request asks the upstream to run a different method
/// than its request line (`crate::method_override`). Explains why and what to
/// do instead, so an agent resends with the real method rather than retrying
/// the same request or hunting for another spelling.
pub fn method_override_refused<S>(
    method: &str,
    path: &str,
    found: &super::method_override::Mismatch,
) -> Response<ForwardBody<S>> {
    decided(Decision::Blocked, {
        let super::method_override::Mismatch { via, named } = found;
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": "method_override_refused",
                "message": format!(
                    "OneCLI refused {method} {path}: {via} asks the service to run it as \
                     \"{named}\" instead of {method}. Services differ on whether they honor \
                     a method override, so OneCLI can't tell which one would run and never \
                     forwards a request that could be judged as one method and run as \
                     another. Send it again using the method you mean as the HTTP method \
                     itself (for example a real DELETE or PATCH request) and without the \
                     override. If your HTTP client can only send GET and POST, use one that \
                     supports the method."
                ),
                "method": method,
                "path": path,
                "override": named,
            }),
        ))
    })
}

/// The `error` code of [`unclear_path_refused`].
pub const ERROR_UNCLEAR_PATH: &str = "unclear_path_refused";

/// What the refusal of a path that hides a dot segment tells the agent.
pub fn unclear_path_words(method: &str, path: &str) -> String {
    format!(
        "OneCLI refused {method} {path}: the path has a \".\" or \"..\" that is hidden: \
         next to an encoded slash (%2F or %5C), encoded twice (%252e), or before a \";\". \
         Services read that as different addresses, so OneCLI can't tell which one would be \
         called, and it was not sent. Send it again with the full path written out, without \
         the \".\" or \"..\"."
    )
}

/// 403 Forbidden: the path can be read as more than one address
/// (`request_path`).
pub fn unclear_path_refused<S>(method: &str, path: &str) -> Response<ForwardBody<S>> {
    decided(
        Decision::Blocked,
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": ERROR_UNCLEAR_PATH,
                "message": unclear_path_words(method, path),
                "method": method,
                "path": path,
            }),
        )),
    )
}

/// 403 Forbidden — request blocked by a policy rule.
pub fn blocked_by_policy<S>(
    method: &str,
    path: &str,
    rule_name: &str,
    session_id: Option<&str>,
    workspace_id: Option<&str>,
) -> Response<ForwardBody<S>> {
    decided(Decision::Blocked, {
        // A block comes from the vault's permissions or from an organization
        // guardrail (which a vault's people cannot change at all), so the
        // link informs rather than promising an edit.
        let url = crate::links::policy(session_id, workspace_id);
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": "blocked_by_policy",
                "message": format!(
                    "Blocked by OneCLI policy rule \"{rule_name}\". \
                     {method} {path} is not allowed. \
                     Review this agent session in your OneCLI dashboard."
                ),
                "rule_name": rule_name,
                "method": method,
                "path": path,
                "url": url,
            }),
        ))
    })
}

/// 403 Forbidden — no allow rule matched in deny-by-default mode.
pub fn blocked_by_default_policy<S>(
    method: &str,
    path: &str,
    host: &str,
    session_id: Option<&str>,
    workspace_id: Option<&str>,
) -> Response<ForwardBody<S>> {
    decided(Decision::Blocked, {
        let url = crate::links::policy(session_id, workspace_id);
        let (hostname, _) = crate::egress::split_authority(host, 0);
        with_no_retry(json_error(
            StatusCode::FORBIDDEN,
            serde_json::json!({
                "error": "blocked_by_default_policy",
                "message": format!(
                    "A default-deny policy blocked this request. \
                     {method} {hostname}{path} is not permitted for this agent session. \
                     Ask an organization administrator to allow the destination."
                ),
                "method": method,
                "host": hostname,
                "path": path,
                "url": url,
            }),
        ))
    })
}

/// 429 Too Many Requests — request rate-limited by a policy rule.
pub fn rate_limited<S>(
    limit: u64,
    window: &str,
    retry_after_secs: u64,
) -> Response<ForwardBody<S>> {
    decided(Decision::Throttled, {
        let mut resp = json_error(
            StatusCode::TOO_MANY_REQUESTS,
            serde_json::json!({
                "error": "rate_limited",
                "message": "This request was rate-limited by an OneCLI policy rule.",
                "limit": limit,
                "window": window,
            }),
        );
        if let Ok(val) = HeaderValue::try_from(retry_after_secs.to_string()) {
            resp.headers_mut().insert("retry-after", val);
        }
        resp
    })
}

/// A held request could not receive a trustworthy approval decision.
/// Unlike a pre-hold failure, never invite an automatic retry of this attempt.
pub fn approval_wait_unavailable<S>(approval_id: &str) -> Response<ForwardBody<S>> {
    with_no_retry(json_error(
        StatusCode::BAD_GATEWAY,
        serde_json::json!({
            "error": "approval_store_unavailable",
            "message": "OneCLI could not obtain an approval decision because the manual approval service is temporarily unavailable. The request was not forwarded. Do not retry automatically. A new attempt requires an explicit user request and must go through the same gateway policy and approval checks.",
            "approval_id": approval_id,
        }),
    ))
}

/// 502 Bad Gateway — approval store unavailable before a hold is established.
pub fn approval_store_unavailable<S>() -> Response<ForwardBody<S>> {
    json_error(
        StatusCode::BAD_GATEWAY,
        serde_json::json!({
            "error": "approval_store_unavailable",
            "message": "OneCLI manual approval service is temporarily unavailable.",
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::test_support::{body_json, TestBody};
    use super::*;

    // House copy style: no em dashes in user-facing text (the web app pins
    // the same rule in ui-copy-guard.test.ts). Gateway refusal messages are
    // relayed verbatim by agents into chat and Slack, so they are user-facing
    // copy too. This scans THIS FILE's source for em dashes inside string
    // literals — comments keep theirs (not copy).
    #[test]
    fn response_messages_hold_no_em_dashes() {
        let source = include_str!("response.rs");
        for (i, line) in source.lines().enumerate() {
            let trimmed = line.trim_start();
            if trimmed.starts_with("//") || trimmed.starts_with('*') {
                continue;
            }
            // Only flag lines where the dash sits inside a quoted run.
            if line.contains('\u{2014}') {
                let in_string = line
                    .split('"')
                    .enumerate()
                    .any(|(idx, seg)| idx % 2 == 1 && seg.contains('\u{2014}'));
                assert!(
                    !in_string,
                    "em dash in a user-facing message at response.rs:{}: {}",
                    i + 1,
                    line.trim()
                );
            }
        }
    }

    // A blank value must read as "unconfigured", not as a configured empty
    // string — otherwise every dashboard link becomes "/connections" with no
    // host, and the startup warning that would have flagged it stays quiet.

    // `main`'s warnings branch on the cached resolution's source. Asserting
    // that `dashboard_url` and the source come from ONE resolution is what
    // keeps the warning honest: a Fallback source must mean the fallback URL
    // is actually in use.
    //
    // Env-free: the resolution caches in a `OnceLock`, so whichever value this
    // process resolved first is the one under test either way — and mutating
    // env vars here would race the rest of the suite.
    #[test]
    fn startup_warning_source_agrees_with_the_url_actually_in_use() {
        let resolved = resolved_dashboard();
        assert_eq!(dashboard_url(), resolved.url);
        if resolved.source == DashboardUrlSource::Fallback {
            assert_eq!(dashboard_url(), DASHBOARD_URL_FALLBACK);
        }
    }

    #[test]
    fn proxy_auth_required_has_correct_status_and_header() {
        let resp = proxy_auth_required();
        assert_eq!(resp.status(), StatusCode::PROXY_AUTHENTICATION_REQUIRED);
        let auth_header = resp
            .headers()
            .get("proxy-authenticate")
            .expect("should have Proxy-Authenticate header");
        assert_eq!(auth_header, "Basic realm=\"OneCLI Gateway\"");
        assert_eq!(resp.headers()["content-type"], "application/json");
        assert_eq!(resp.headers()[DECISION_HEADER], "unauthenticated");
        assert_eq!(resp.headers()[ERROR_HEADER], "unauthenticated");
        // A 407 stays a 407 for git too, never put in git's words.
        assert!(resp.extensions().get::<GatewayAnswer>().is_none());
    }

    // The code is read without the body, which a vendor's client may be
    // sent in its vendor's shape.
    #[tokio::test]
    async fn every_error_names_its_code_in_a_header() {
        let forwarded: Response<TestBody> = blocked_by_policy("GET", "/x", "r", None, None);
        assert_eq!(forwarded.headers()[ERROR_HEADER], "blocked_by_policy");
        assert_eq!(body_json(forwarded).await["error"], "blocked_by_policy");

        let before_forwarding = invalid_proxy_target();
        let code = before_forwarding.headers()[ERROR_HEADER].clone();
        assert_eq!(
            axum_body_json(before_forwarding).await["error"],
            code.to_str().unwrap()
        );

        // An answer that is no error names none.
        let ok: Response<TestBody> = json(StatusCode::OK, serde_json::json!({ "ok": true }));
        assert!(ok.headers().get(ERROR_HEADER).is_none());
    }

    async fn axum_body_json(resp: Response<axum::body::Body>) -> serde_json::Value {
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).expect("valid JSON")
    }

    /// An agent with no working token, on either door, is told where the
    /// token goes and where to learn how to get one: `onecli status` and
    /// the docs. The two answers end with the same help, and the words
    /// never say whether a token came, or why it did not work.
    #[tokio::test]
    async fn the_no_token_answers_send_the_agent_to_the_docs() {
        let help = "No token, or it stopped working? Run onecli status, or read https://onecli.sh/docs/for-agents.md";
        let proxy = axum_body_json(proxy_auth_required()).await;
        assert_eq!(
            proxy,
            serde_json::json!({
                "error": "unauthenticated",
                "message": format!("Send the agent session's token (oc_agent_...) as the proxy password. {help}"),
            })
        );
        let address = axum_body_json(bearer_required()).await;
        assert_eq!(
            address,
            serde_json::json!({
                "error": "unauthenticated",
                "message": format!("Send the agent session's token (oc_agent_...) as Authorization: Bearer <token>. {help}"),
            })
        );
        // A docs link is for the agent, never the person: it is not the
        // `url` field agents send their person.
        assert!(proxy.get("url").is_none() && address.get("url").is_none());
    }

    /// The TLS hint stays its own answer: a token sent over plain to a
    /// gateway that serves TLS is not told to read the docs.
    #[tokio::test]
    async fn the_use_tls_407_keeps_its_own_body() {
        let resp = proxy_auth_required_use_tls();
        assert_eq!(resp.status(), StatusCode::PROXY_AUTHENTICATION_REQUIRED);
        assert_eq!(
            resp.headers()["proxy-authenticate"],
            "Basic realm=\"OneCLI Gateway\""
        );
        assert_eq!(
            axum_body_json(resp).await,
            serde_json::json!({
                "error": "use_tls",
                "message": "This gateway takes agent session tokens over TLS only. Use the https:// proxy URL.",
            })
        );
    }

    #[tokio::test]
    async fn service_needs_reconnect_names_the_account_and_links_its_reconnect() {
        let choice = crate::connect::ServiceChoice {
            id: "conn 1".to_string(),
            label: Some("jo@acme.com".to_string()),
            provider: "google-calendar".to_string(),
            display_name: Some("Google Calendar"),
            host: None,
        };
        let resp: Response<TestBody> = service_needs_reconnect(&choice, Some("ws-1"));
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(resp.headers()["x-should-retry"], "false");

        use http_body_util::BodyExt;
        let body = match resp.into_body() {
            Either::Left(full) => full.collect().await.expect("collect").to_bytes(),
            Either::Right(_) => panic!("expected a full body"),
        };
        let json: serde_json::Value = serde_json::from_slice(&body).expect("valid JSON");
        assert_eq!(json["error"], "service_needs_reconnect");
        assert_eq!(json["provider"], "google-calendar");
        assert_eq!(json["service_id"], "conn 1");
        let url = json["url"].as_str().expect("url");
        // The vault's short link. The id is encoded so it cannot inject
        // params.
        assert!(url.ends_with("/v/ws-1?reconnect=conn%201"), "{url}");
        let message = json["message"].as_str().expect("message");
        assert!(
            message.contains("Google Calendar service (jo@acme.com)"),
            "{message}"
        );
        assert!(message.contains(url), "the message carries the link");
    }

    /// A custom key the server rejected (a git request's): the key is to be
    /// replaced, on its page for a vault's key, in words for a shared one.
    #[tokio::test]
    async fn key_needs_replacing_says_where_the_key_is_replaced() {
        let key = |scope: &str| inject::secret_choice::SecretRef {
            id: "sec 1".to_string(),
            name: "ci\u{1b} key".to_string(),
            scope: scope.to_string(),
        };
        let resp: Response<TestBody> = key_needs_replacing(&key("workspace"), Some("ws-1"));
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(resp.headers()["x-should-retry"], "false");
        let json = test_support::body_json(resp).await;
        assert_eq!(json["error"], "service_needs_reconnect");
        assert_eq!(json["provider"], "custom");
        assert_eq!(json["service_id"], "sec 1");
        let url = json["url"].as_str().expect("url");
        assert!(url.ends_with("/v/ws-1?service=sec%201"), "{url}");
        let message = json["message"].as_str().expect("message");
        assert!(
            message
                .starts_with("The custom key \"ci key\" needs a new value: the server rejected it"),
            "{message}"
        );
        assert!(message.ends_with(url), "{message}");

        let shared: Response<TestBody> = key_needs_replacing(&key("organization"), Some("ws-1"));
        let shared = test_support::body_json(shared).await;
        assert!(shared.get("url").is_none(), "{shared}");
        let message = shared["message"].as_str().expect("message");
        assert!(
            message.contains("in the organization's shared services"),
            "{message}"
        );
        assert!(!message.contains("http"), "{message}");
    }

    #[test]
    fn no_service_preserves_status() {
        let resp: Response<TestBody> = no_service(
            StatusCode::UNAUTHORIZED,
            "gmail.googleapis.com",
            "/",
            None,
            None,
        );
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            resp.headers().get("content-type").unwrap(),
            "application/json"
        );
        assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");
    }

    /// A known app: the answer names the app, and the link opens that app's
    /// connect flow in the vault, for the session that asked.
    #[tokio::test]
    async fn no_service_for_a_known_app_names_the_app_and_the_link() {
        let resp: Response<TestBody> = no_service(
            StatusCode::UNAUTHORIZED,
            "api.resend.com",
            "/emails",
            Some("v1"),
            Some("ses-1"),
        );
        let json = body_json(resp).await;
        assert_eq!(json["error"], "no_service");
        assert_eq!(json["provider"], "resend");
        assert_eq!(json["hostname"], "api.resend.com");
        assert_eq!(
            json["url"],
            format!("{}/v/v1?add=resend&session=ses-1", dashboard_url())
        );
        let message = json["message"].as_str().unwrap();
        assert_eq!(
            message,
            format!(
                "Resend is not in this agent session's vault. A person can add it here: {}/v/v1?add=resend&session=ses-1",
                dashboard_url()
            )
        );
    }

    /// Any other host: the answer names the host, and the link opens the new
    /// key form with the host filled in. The request's path is kept.
    #[tokio::test]
    async fn no_service_for_an_unknown_host_names_the_host_and_the_link() {
        let resp: Response<TestBody> = no_service(
            StatusCode::FORBIDDEN,
            "api.internal.example",
            "/v2/things",
            Some("v1"),
            None,
        );
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let json = body_json(resp).await;
        assert_eq!(json["error"], "no_service");
        assert_eq!(json["hostname"], "api.internal.example");
        assert_eq!(json["path"], "/v2/things");
        assert_eq!(
            json["message"],
            format!(
                "Nothing in this agent session's vault serves api.internal.example. A person can add a key for it here: {}/v/v1?add=api.internal.example",
                dashboard_url()
            )
        );
        assert_eq!(
            json["url"],
            format!("{}/v/v1?add=api.internal.example", dashboard_url())
        );
        assert!(json.get("provider").is_none());
    }

    /// Without a vault the link is the dashboard itself, never `/v/`.
    #[tokio::test]
    async fn no_service_without_a_vault_links_the_dashboard() {
        let resp: Response<TestBody> = no_service(
            StatusCode::UNAUTHORIZED,
            "api.resend.com",
            "/",
            None,
            Some("ses-1"),
        );
        assert_eq!(body_json(resp).await["url"], dashboard_url());
    }

    /// `not_in_session` names the service by id and the session's page,
    /// where a person adds it. An app's service names its app. A key
    /// names the app of the host, or the host.
    #[tokio::test]
    async fn not_in_session_names_the_service_and_the_sessions_page() {
        let app: Response<TestBody> = not_in_session(
            StatusCode::UNAUTHORIZED,
            "conn_1",
            Some("resend"),
            "api.resend.com",
            "/emails",
            Some("v1"),
            Some("ses-1"),
        );
        assert_eq!(app.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(app.headers()["x-should-retry"], "false");
        let json = body_json(app).await;
        assert_eq!(json["error"], "not_in_session");
        assert_eq!(json["provider"], "resend");
        assert_eq!(json["service_id"], "conn_1");
        assert_eq!(
            json["url"],
            format!("{}/v/v1?session=ses-1", dashboard_url())
        );
        let message = json["message"].as_str().unwrap();
        assert_eq!(
            message,
            format!(
                "The vault has Resend connected, but this agent session does not include it. A person can add it on the session's page: {}/v/v1?session=ses-1",
                dashboard_url()
            )
        );

        let key: Response<TestBody> = not_in_session(
            StatusCode::FORBIDDEN,
            "sec_1",
            None,
            "api.internal.example",
            "/",
            Some("v1"),
            None,
        );
        let json = body_json(key).await;
        assert_eq!(json["provider"], "api.internal.example");
        // A key is named by the host it serves, in words that read right
        // for any host: never "a <host> service".
        let message = json["message"].as_str().unwrap();
        assert!(
            message.starts_with("The vault has a service for api.internal.example, but"),
            "{message}"
        );
        assert_eq!(json["service_id"], "sec_1");
        assert_eq!(json["url"], format!("{}/v/v1", dashboard_url()));
    }

    /// `claim_required` names the app that owns the host, else the host,
    /// and the day the account ends. It carries no link and no service.
    #[tokio::test]
    async fn claim_required_names_the_app_or_the_host_and_the_day_the_account_ends() {
        // 22 Dec 2026, 10:00 UTC.
        let until_ms = 1_797_933_600_000;
        for (hostname, provider, name) in [
            ("api.github.com", "github", "GitHub"),
            (
                "api.internal.example",
                "api.internal.example",
                "api.internal.example",
            ),
        ] {
            let resp: Response<TestBody> = claim_required(hostname, "/user", until_ms);
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            assert_eq!(resp.headers()[DECISION_HEADER], "claim_required");
            assert_eq!(resp.headers()["x-should-retry"], "false");
            assert_eq!(resp.headers()["content-type"], "application/json");
            let message = format!(
                "{name} is not connected yet: this OneCLI account waits for your person to claim it. \
                 It ends on 22 Dec. Run `onecli status` for the link, or send your person the one your sign-up gave you."
            );
            assert_eq!(
                claim_required_message(hostname, "/user", until_ms),
                message,
                "a check says the same words"
            );
            assert_eq!(
                body_json(resp).await,
                serde_json::json!({
                    "error": "claim_required",
                    "message": message,
                    "provider": provider,
                })
            );
        }
    }

    /// The day is the UTC one, with no leading zero, and a moment no
    /// calendar holds leaves the sentence out and the rest whole.
    #[test]
    fn the_day_an_unclaimed_account_ends_is_read_in_utc() {
        // The last millisecond of 31 Dec 2026, then 3 May 2027 at midnight.
        assert_eq!(ends_on(1_798_761_599_999).as_deref(), Some("31 Dec"));
        assert_eq!(ends_on(1_809_302_400_000).as_deref(), Some("3 May"));
        assert_eq!(ends_on(i64::MAX), None);
        assert_eq!(
            claim_required_message("example.com", "/", i64::MAX),
            "example.com is not connected yet: this OneCLI account waits for your person to claim it. \
             Run `onecli status` for the link, or send your person the one your sign-up gave you."
        );
    }

    /// Past the hourly cap: 429 with when to try again, in the same shape.
    #[tokio::test]
    async fn unclaimed_rate_limited_says_the_cap_and_when_to_retry() {
        let resp: Response<TestBody> = unclaimed_rate_limited("httpbin.org", "/get", 120, 42);
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(resp.headers()[DECISION_HEADER], "throttled");
        assert_eq!(resp.headers()["retry-after"], "42");
        assert_eq!(
            body_json(resp).await,
            serde_json::json!({
                "error": "unclaimed_rate_limited",
                "message": "This OneCLI account waits for your person to claim it, and until then it sends 120 calls an hour. \
                            Wait, then try again. Run `onecli status` for the link, or send your person the one your sign-up gave you.",
                "provider": "httpbin.org",
            })
        );
    }

    /// The two answers for a withheld service name it and link its own
    /// page: never the link that adds it (the session lists it and the vault
    /// has it).
    #[tokio::test]
    async fn a_withheld_service_is_named_with_its_own_page_and_no_command() {
        use crate::connect::Withholding;
        let page = format!("{}/v/v1?service=conn%201", dashboard_url());
        for (why, code, message) in [
            (
                Withholding::NotSet,
                "permission_not_set",
                format!("Resend is in this agent session, but what agents may do with it is not set. Ask your person to set it: {page}"),
            ),
            (
                Withholding::Never,
                "permission_never",
                format!("Resend is in this agent session, but this vault is set to never give it to agents, so the call went out without it. Only your person can change that: {page}"),
            ),
        ] {
            let app: Response<TestBody> = withheld(
                Uncredentialed::Sent(StatusCode::UNAUTHORIZED),
                why,
                "conn 1",
                Some("resend"),
                "api.resend.com",
                "/emails",
                Some("v1"),
            );
            assert_eq!(app.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(app.headers()["x-should-retry"], "false");
            assert_eq!(
                body_json(app).await,
                serde_json::json!({
                    "error": code,
                    "message": message,
                    "provider": "resend",
                    "service_id": "conn 1",
                    "url": page,
                })
            );
        }

        let key: Response<TestBody> = withheld(
            Uncredentialed::Sent(StatusCode::FORBIDDEN),
            Withholding::Never,
            "sec_1",
            None,
            "api.internal.example",
            "/",
            Some("v1"),
        );
        assert_eq!(key.status(), StatusCode::FORBIDDEN);
        let json = body_json(key).await;
        assert_eq!(json["error"], "permission_never");
        assert_eq!(json["provider"], "api.internal.example");
        assert_eq!(json["service_id"], "sec_1");
        assert_eq!(
            json["url"],
            format!("{}/v/v1?service=sec_1", dashboard_url())
        );
    }

    /// A request the gateway did not send (the address form) is a 403, and
    /// the two answers that say what became of it say it was not sent.
    #[tokio::test]
    async fn a_request_that_was_not_sent_is_never_said_to_have_gone_out() {
        use crate::connect::Withholding;
        let never: Response<TestBody> = withheld(
            Uncredentialed::NotSent,
            Withholding::Never,
            "sec_1",
            None,
            "api.internal.example",
            "/",
            Some("v1"),
        );
        assert_eq!(never.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            body_json(never).await["message"],
            format!(
                "A service for api.internal.example is in this agent session, but this vault is set to never give it to agents, so the call was not sent. Only your person can change that: {}/v/v1?service=sec_1",
                dashboard_url()
            )
        );

        let unreadable: Response<TestBody> = credential_unavailable(
            Uncredentialed::NotSent,
            "sec_1",
            "api.internal.example",
            "/",
            Some("v1"),
        );
        assert_eq!(unreadable.status(), StatusCode::FORBIDDEN);
        let json = body_json(unreadable).await;
        let message = json["message"].as_str().unwrap();
        assert!(
            message.contains("so the request was not sent."),
            "{message}"
        );
        assert!(!message.contains("without it"), "{message}");
    }

    /// The unreadable key's own page, where its value is entered again:
    /// never the link that adds a service the session already has.
    #[tokio::test]
    async fn credential_unavailable_says_enter_it_again_and_links_the_service() {
        let resp: Response<TestBody> = credential_unavailable(
            Uncredentialed::Sent(StatusCode::UNAUTHORIZED),
            "sec 1",
            "api.anthropic.com",
            "/v1/messages",
            Some("v1"),
        );
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        let json = body_json(resp).await;
        assert_eq!(json["error"], "credential_unavailable");
        assert_eq!(json["service_id"], "sec 1");
        assert_eq!(
            json["url"],
            format!("{}/v/v1?service=sec%201", dashboard_url())
        );
        let message = json["message"].as_str().unwrap();
        assert!(message.contains("enter the key again"), "{message}");
        assert!(
            message.contains("so the request was sent without it."),
            "{message}"
        );
    }

    fn two_gmail_accounts() -> Vec<crate::connect::ServiceChoice> {
        vec![
            crate::connect::ServiceChoice {
                id: "conn_1".to_string(),
                label: Some("alice@gmail.com".to_string()),
                provider: "gmail".to_string(),
                display_name: Some("Gmail"),
                host: None,
            },
            crate::connect::ServiceChoice {
                id: "conn_2".to_string(),
                label: Some("alice.work@company.com".to_string()),
                provider: "confluence".to_string(),
                display_name: Some("Confluence"),
                host: None,
            },
        ]
    }

    /// One code for every kind of several: each choice names its app.
    #[tokio::test]
    async fn multiple_services_returns_409_with_choices() {
        let resp: Response<TestBody> = multiple_services(&two_gmail_accounts());
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");

        let json = body_json(resp).await;
        assert_eq!(json["error"], "multiple_services");
        assert_eq!(json["header"], "x-onecli-service-id");
        assert!(json.get("connections").is_none());
        let services = json["services"].as_array().unwrap();
        assert_eq!(services.len(), 2);
        assert_eq!(services[0]["id"], "conn_1");
        assert_eq!(services[0]["label"], "alice@gmail.com");
        assert_eq!(services[0]["provider"], "gmail");
        assert_eq!(services[0]["display_name"], "Gmail");
        assert_eq!(services[1]["provider"], "confluence");
        assert_eq!(json["example"], "x-onecli-service-id: conn_1");
        // The sentence alone is enough to name the right one.
        let message = json["message"].as_str().unwrap();
        assert!(
            message.contains(
                "Gmail alice@gmail.com (id conn_1), Confluence alice.work@company.com (id conn_2)."
            ),
            "{message}"
        );
        assert!(message.contains("x-onecli-service-id: <id>"), "{message}");
    }

    /// A label is a person's text: it cannot break the sentence's line, and a
    /// long list stays short.
    #[test]
    fn choices_in_words_cleans_labels_and_stops_at_five() {
        let choice = |n: usize| crate::connect::ServiceChoice {
            id: format!("c{n}"),
            label: Some(format!("a\n\u{202e}b{n}")),
            provider: "gmail".to_string(),
            display_name: Some("Gmail"),
            host: None,
        };
        let words = choices_in_words(&(1..=7).map(choice).collect::<Vec<_>>());
        assert!(
            !words.contains('\n') && !words.contains('\u{202e}'),
            "{words}"
        );
        assert!(words.contains("(id c5), and 2 more in services"), "{words}");
        assert!(!words.contains("(id c6)"), "{words}");
        let mut unnamed = choice(1);
        unnamed.label = None;
        assert_eq!(choices_in_words(&[unnamed]), "Gmail (id c1)");
    }

    #[tokio::test]
    async fn multiple_services_empty_list() {
        let resp: Response<TestBody> = multiple_services(&[]);
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");
        assert_eq!(
            body_json(resp).await["example"],
            "x-onecli-service-id: SERVICE_ID"
        );
    }

    #[tokio::test]
    async fn service_not_found_lists_the_sessions_services() {
        let resp: Response<TestBody> = service_not_found("conn-xyz", &two_gmail_accounts());
        let json = body_json(resp).await;
        assert_eq!(json["error"], "service_not_found");
        assert_eq!(json["header"], "x-onecli-service-id");
        assert_eq!(json["services"].as_array().unwrap().len(), 2);
        assert!(json.get("connections").is_none());
    }

    #[test]
    fn service_not_found_has_correct_status_and_headers() {
        let resp: Response<TestBody> = service_not_found("conn-xyz", &[]);
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            resp.headers().get("content-type").unwrap(),
            "application/json"
        );
        assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");
    }

    /// A call that waited on its connection and ran out of time reads as a
    /// request that expired, and brings the page its person answers on:
    /// nothing of it is kept to answer later.
    #[tokio::test]
    async fn an_expired_wait_carries_the_page_to_bring_a_person_to() {
        use http_body_util::BodyExt;
        const PAGE: &str = "https://app.example.test/approve/ws_1/s_1";
        let resp: Response<TestBody> =
            approval_wait_expired("approval-123", PAGE, Held::OutsideARun);
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");
        let bytes = match resp.into_body() {
            Either::Left(full) => full.collect().await.expect("collect body").to_bytes(),
            Either::Right(_) => panic!("expected full response"),
        };
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("valid JSON");
        assert_eq!(body["error"], "manual_approval_denied");
        assert_eq!(body["reason"], "expired");
        assert_eq!(body["approval_id"], "approval-123");
        assert_eq!(body["url"], PAGE);
        let message = body["message"].as_str().expect("message");
        // A client that shows only the message still shows the link whole.
        assert!(message.ends_with(PAGE), "{message}");
        for guidance in [
            "It was not refused",
            "OneCLI could not keep this call: it waited on its connection",
            "Tell your person and give them this link",
            "Run with `onecli exec -- <command>`, such a call does not wait",
            "Do not send it again before your person knows",
        ] {
            assert!(message.contains(guidance), "{message}");
        }
    }

    #[test]
    fn why_a_call_waits_is_its_secret_then_its_agent_s_asking_then_its_run() {
        // A secret read waits whatever its agent asked, in a run or not.
        assert_eq!(Held::of(true, false, false), Held::SecretRead);
        assert_eq!(Held::of(true, true, true), Held::SecretRead);
        assert_eq!(Held::of(false, true, true), Held::Asked);
        assert_eq!(Held::of(false, true, false), Held::Asked);
        // A call of a run that did not stop at once: `onecli exec` is
        // already there, so it is not what its agent is told to do.
        assert_eq!(Held::of(false, false, true), Held::InARun);
        assert_eq!(Held::of(false, false, false), Held::OutsideARun);
    }

    /// `onecli exec` is the way out of the wait only for a call it would
    /// stop at once. The other calls that wait are told what is true of
    /// them, and never to run with it.
    #[tokio::test]
    async fn an_expired_wait_promises_onecli_exec_only_where_it_would_stop_the_call() {
        use http_body_util::BodyExt;
        const PAGE: &str = "https://app.example.test/approve/ws_1/s_1";
        for (held, says) in [
            (Held::InARun, "OneCLI could not keep this call: it waited"),
            (
                Held::Asked,
                "It was sent with `X-OneCLI-Keep: false`, so OneCLI did not keep it: it waited",
            ),
            (
                Held::SecretRead,
                "Only this one request can be approved, not its command, also under `onecli exec`.",
            ),
        ] {
            let resp: Response<TestBody> = approval_wait_expired("approval-123", PAGE, held);
            let bytes = match resp.into_body() {
                Either::Left(full) => full.collect().await.expect("collect body").to_bytes(),
                Either::Right(_) => panic!("expected full response"),
            };
            let body: serde_json::Value = serde_json::from_slice(&bytes).expect("valid JSON");
            assert_eq!(body["reason"], "expired", "{held:?}");
            assert_eq!(body["url"], PAGE, "{held:?}");
            let message = body["message"].as_str().expect("message");
            assert!(message.contains(says), "{held:?}: {message}");
            assert!(!message.contains("Run with"), "{held:?}: {message}");
            for guidance in [
                "It was not refused",
                "Tell your person and give them this link",
                "it waits up to 3 minutes for their answer again",
                "Do not send it again before your person knows",
            ] {
                assert!(message.contains(guidance), "{held:?}: {message}");
            }
            assert!(message.ends_with(PAGE), "{held:?}: {message}");
        }
    }

    /// A call that stopped for a person says what its agent does next, and
    /// each of the three says something else: collect the answer, wait a
    /// moment, or run the command again.
    #[tokio::test]
    async fn a_pending_call_says_what_its_agent_does_next() {
        use http_body_util::BodyExt;
        const PAGE: &str = "https://app.example.test/approve/ws_1/s_1";
        let message = |waits: Waits| async move {
            let resp: Response<TestBody> = approval_pending("approval-123", PAGE, 0, waits);
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            assert_eq!(resp.headers()[APPROVAL_ID_HEADER], "approval-123");
            let bytes = match resp.into_body() {
                Either::Left(full) => full.collect().await.expect("collect body").to_bytes(),
                Either::Right(_) => panic!("expected full response"),
            };
            let body: serde_json::Value = serde_json::from_slice(&bytes).expect("valid JSON");
            assert_eq!(body["error"], ERROR_APPROVAL_PENDING);
            assert_eq!(body["url"], PAGE);
            body["message"].as_str().expect("message").to_string()
        };

        let kept = message(Waits::ForAPerson).await;
        assert!(kept.contains("OneCLI kept the call and sends it itself"));
        assert!(kept.ends_with(PAGE), "{kept}");

        let sending = message(Waits::ToBeSent).await;
        assert!(sending.contains("OneCLI is sending it now"), "{sending}");

        // Not kept: nothing promises it will be sent, or an answer to wait
        // for. The link still ends the message.
        let command = message(Waits::ForItsCommand).await;
        for guidance in [
            "OneCLI could not keep this call",
            "OneCLI will not send it for you",
            "\"Approve the command\"",
            "run the same command again",
            "`onecli approvals wait approval-123` waits for their answer",
        ] {
            assert!(command.contains(guidance), "{command}");
        }
        assert!(!command.contains("sends it itself"), "{command}");
        assert!(!command.contains("service's answer"), "{command}");
        assert!(command.ends_with(PAGE), "{command}");
    }

    #[test]
    fn manual_approval_denied_has_correct_status_and_headers() {
        let resp: Response<TestBody> = manual_approval_denied("approval-123", Rejection::Declined);
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            resp.headers().get("content-type").unwrap(),
            "application/json"
        );
        assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");
    }

    #[tokio::test]
    async fn approval_rejection_scopes_outcome_to_one_request() {
        use http_body_util::BodyExt;
        for (outcome, reason, description) in [
            (
                Rejection::Declined,
                "declined",
                "The reviewer declined this approval request.",
            ),
            (
                Rejection::Expired,
                "expired",
                "This approval request expired without approval.",
            ),
        ] {
            let resp: Response<TestBody> = manual_approval_denied("approval-123", outcome);
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
            assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");
            let bytes = match resp.into_body() {
                Either::Left(full) => full.collect().await.expect("collect body").to_bytes(),
                Either::Right(_) => panic!("expected full response"),
            };
            let body: serde_json::Value = serde_json::from_slice(&bytes).expect("valid JSON");
            assert_eq!(body["error"], "manual_approval_denied");
            assert_eq!(body["approval_id"], "approval-123");
            assert_eq!(body["reason"], reason);
            let message = body["message"].as_str().expect("message");
            assert!(message.starts_with(description));
            for guidance in [
                "not forwarded to the service",
                "Do not automatically retry or bypass approval",
                "revise the draft without sending",
                "When your person explicitly asks to send or try again",
                "even if the content is unchanged",
                "requires fresh approval",
            ] {
                assert!(message.contains(guidance), "missing guidance: {guidance}");
            }
        }
    }

    #[tokio::test]
    async fn approval_wait_failure_is_not_a_decline_or_expiry() {
        use http_body_util::BodyExt;
        let resp: Response<TestBody> = approval_wait_unavailable("approval-123");
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");
        assert_eq!(
            resp.headers().get("content-type").unwrap(),
            "application/json"
        );
        let bytes = match resp.into_body() {
            Either::Left(full) => full.collect().await.unwrap().to_bytes(),
            Either::Right(_) => panic!("expected full response"),
        };
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"], "approval_store_unavailable");
        assert_eq!(body["approval_id"], "approval-123");
        assert!(body.get("reason").is_none());
        let message = body["message"].as_str().unwrap();
        for guidance in [
            "request was not forwarded",
            "Do not retry automatically",
            "explicit user request",
            "same gateway policy and approval checks",
        ] {
            assert!(message.contains(guidance), "missing guidance: {guidance}");
        }
        assert!(!message.contains("expired"));
        assert!(!message.contains("declined"));
    }

    #[test]
    fn blocked_by_policy_has_correct_status_and_headers() {
        let resp: Response<TestBody> =
            blocked_by_policy("POST", "/api/v1/send", "Block sending", None, None);
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            resp.headers().get("content-type").unwrap(),
            "application/json"
        );
        assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");
    }

    /// A paused session is told so, in the API's code and words, with the
    /// connection closed. Never the words of a session that is over.
    #[tokio::test]
    async fn session_paused_says_paused_and_closes_the_connection() {
        let resp: Response<TestBody> = session_stopped(crate::connect::Stopped::Paused);
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(resp.headers()["connection"], "close");
        assert_eq!(resp.headers()["x-should-retry"], "false");
        assert_eq!(resp.headers()["x-onecli-decision"], "unauthenticated");
        assert_eq!(
            body_json(resp).await,
            serde_json::json!({
                "error": "session_paused",
                "message": "This agent session is paused: what started it cannot use its vault now. Nothing was sent. It works again when it can. Tell your person.",
            })
        );
        let over: Response<TestBody> = session_stopped(crate::connect::Stopped::Over);
        assert_eq!(body_json(over).await["error"], "session_over");
    }

    /// A policy block links to the BLOCKED session's page. Without a session
    /// id it falls back to the vault.
    #[tokio::test]
    async fn policy_blocks_link_to_the_blocked_session() {
        let base = dashboard_url();
        let rule: Response<TestBody> =
            blocked_by_policy("POST", "/send", "Block sending", Some("ses-1"), Some("ws1"));
        assert_eq!(
            body_json(rule).await["url"],
            format!("{base}/v/ws1?session=ses-1")
        );
        let deny: Response<TestBody> = blocked_by_default_policy(
            "GET",
            "/v1/x",
            "api.example.com:443",
            Some("ses-1"),
            Some("ws1"),
        );
        assert_eq!(
            body_json(deny).await["url"],
            format!("{base}/v/ws1?session=ses-1")
        );
        let unknown: Response<TestBody> =
            blocked_by_policy("POST", "/send", "Block sending", None, Some("ws1"));
        assert_eq!(body_json(unknown).await["url"], format!("{base}/v/ws1"));
    }

    #[tokio::test]
    async fn a_default_deny_names_an_ipv6_host_whole() {
        let deny: Response<TestBody> =
            blocked_by_default_policy("GET", "/v1/x", "[2001:db8::1]:443", None, None);
        let body = body_json(deny).await;
        assert_eq!(body["host"], "[2001:db8::1]");
        let plain: Response<TestBody> =
            blocked_by_default_policy("GET", "/v1/x", "api.example.com:443", None, None);
        assert_eq!(body_json(plain).await["host"], "api.example.com");
    }

    #[tokio::test]
    async fn a_timed_out_lookup_is_a_504_that_names_only_the_host() {
        let refusal = crate::egress::GuardRefusal::LookupTimedOut(crate::egress::LookupTimedOut {
            host: "api.example.com".to_string(),
        });
        let resp: Response<TestBody> = guard_refusal(&refusal);

        assert_eq!(resp.status(), StatusCode::GATEWAY_TIMEOUT);
        assert!(
            resp.headers().get("x-should-retry").is_none(),
            "nothing was sent, so the client may send the request again",
        );
        let json = body_json(resp).await;
        assert_eq!(json["error"], "destination_lookup_timeout");
        assert_eq!(json["host"], "api.example.com");
        let mut keys: Vec<&str> = json
            .as_object()
            .expect("an object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["error", "host", "message"]);
    }

    #[tokio::test]
    async fn an_address_that_is_not_allowed_keeps_its_403() {
        let refusal =
            crate::egress::GuardRefusal::NotAllowed(crate::egress::DestinationNotAllowed {
                host: "localhost".to_string(),
                own_store: false,
            });
        let resp: Response<TestBody> = guard_refusal(&refusal);
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let body = body_json(resp).await;
        assert_eq!(body["error"], "destination_not_allowed");
        let message = body["message"].to_string();
        assert!(message.contains(crate::egress::ALLOW_ENV), "{message}");
    }

    /// The gateway's own database is refused with the same 403, and its
    /// words name no setting: none opens it.
    #[tokio::test]
    async fn an_own_store_refusal_names_no_setting() {
        let refusal =
            crate::egress::GuardRefusal::NotAllowed(crate::egress::DestinationNotAllowed {
                host: "127.0.0.1".to_string(),
                own_store: true,
            });
        let resp: Response<TestBody> = guard_refusal(&refusal);
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let body = body_json(resp).await;
        assert_eq!(body["error"], "destination_not_allowed");
        let message = body["message"].to_string();
        assert!(message.contains("own database"), "{message}");
        assert!(!message.contains(crate::egress::ALLOW_ENV), "{message}");
    }

    #[tokio::test]
    async fn upstream_timeout_is_a_sanitized_non_retryable_504() {
        let resp: Response<TestBody> = upstream_timeout();

        assert_eq!(resp.status(), StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(
            resp.headers()
                .get("x-should-retry")
                .and_then(|v| v.to_str().ok()),
            Some("false"),
            "an ambiguous timeout must not invite the client to replay it",
        );

        use http_body_util::BodyExt;
        let body = match resp.into_body() {
            Either::Left(full) => full.collect().await.expect("collect full body").to_bytes(),
            Either::Right(_) => panic!("expected Left"),
        };
        let json: serde_json::Value = serde_json::from_slice(&body).expect("valid JSON");

        assert_eq!(
            json["error"], "upstream_timeout",
            "the stable identifier is what callers match on",
        );

        // Sanitized: the body carries the stable id and a human message and
        // nothing else. No upstream URL, no transport or `reqwest` detail, and
        // nothing that could echo an injected credential back to the client.
        let object = json.as_object().expect("object body");
        let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["error", "message"]);

        let rendered = String::from_utf8_lossy(&body).to_string();
        for leak in ["http://", "https://", "reqwest", "Bearer", "token\":"] {
            assert!(
                !rendered.contains(leak),
                "timeout body must not expose {leak:?}: {rendered}",
            );
        }
    }

    // ── service_host_mismatch ─────────────────────────────────────────

    fn choice(id: &str, provider: &str, host: Option<&str>) -> crate::connect::ServiceChoice {
        crate::connect::ServiceChoice {
            id: id.to_string(),
            label: Some(format!("{id}@example.com")),
            provider: provider.to_string(),
            display_name: apps::display_name_for_provider(provider),
            host: host.map(str::to_string),
        }
    }

    /// The agent went to `login.salesforce.com` with an OAuth path. The
    /// answer names the bound host AND the API surface that actually carries
    /// the credential, so the retry is not another miss.
    #[tokio::test]
    async fn service_host_mismatch_on_off_api_path_names_the_api_prefix() {
        let connections = vec![choice(
            "conn_sf",
            "salesforce",
            Some("acme.my.salesforce.com"),
        )];
        let resp: Response<TestBody> = service_host_mismatch(
            "login.salesforce.com",
            "/services/oauth2/userinfo",
            &connections,
        );
        assert_eq!(resp.status(), StatusCode::MISDIRECTED_REQUEST);
        let json = body_json(resp).await;
        let message = json["message"].as_str().unwrap();
        assert!(
            message.contains("https://acme.my.salesforce.com"),
            "{message}"
        );
        assert!(message.contains("/services/data/* paths"), "{message}");
        assert!(
            !message.contains("acme.my.salesforce.com/services/oauth2"),
            "must not suggest re-sending to a path that never injects: {message}"
        );
    }

    /// The #1137 shape: one Salesforce connection, request to the docs'
    /// placeholder host. The agent must get a 421 it can act on alone: the
    /// bound host, and the exact corrected URL to re-send to.
    #[tokio::test]
    async fn service_host_mismatch_single_service_names_corrected_url() {
        let connections = vec![choice(
            "conn_sf",
            "salesforce",
            Some("acme.my.salesforce.com"),
        )];
        let resp: Response<TestBody> = service_host_mismatch(
            "your-domain.my.salesforce.com",
            "/services/data/v60.0/sobjects/Opportunity",
            &connections,
        );
        assert_eq!(resp.status(), StatusCode::MISDIRECTED_REQUEST);
        assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");
        assert_eq!(
            resp.headers().get("content-type").unwrap(),
            "application/json"
        );

        let json = body_json(resp).await;
        assert_eq!(json["error"], "service_host_mismatch");
        assert_eq!(json["requested_host"], "your-domain.my.salesforce.com");
        assert_eq!(json["provider"], "salesforce");
        assert_eq!(json["header"], crate::connect::SERVICE_ID_HEADER);
        let conns = json["services"].as_array().unwrap();
        assert_eq!(conns.len(), 1);
        assert_eq!(conns[0]["id"], "conn_sf");
        assert_eq!(conns[0]["host"], "acme.my.salesforce.com");
        let message = json["message"].as_str().unwrap();
        assert!(
            message.contains("bound to acme.my.salesforce.com"),
            "{message}"
        );
        assert!(
            message.contains("went to your-domain.my.salesforce.com"),
            "{message}"
        );
        assert!(
            message.contains(
                "https://acme.my.salesforce.com/services/data/v60.0/sobjects/Opportunity"
            ),
            "the fix must be a copy-pasteable URL: {message}"
        );
    }

    /// Several bound hosts: list them all and point at the account header,
    /// rather than guessing one URL.
    #[tokio::test]
    async fn service_host_mismatch_many_services_lists_hosts_and_header() {
        let connections = vec![
            choice("conn_prod", "salesforce", Some("acme.my.salesforce.com")),
            choice(
                "conn_sandbox",
                "salesforce",
                Some("acme--dev.sandbox.my.salesforce.com"),
            ),
        ];
        let resp: Response<TestBody> =
            service_host_mismatch("wrong.my.salesforce.com", "/services/data/", &connections);
        assert_eq!(resp.status(), StatusCode::MISDIRECTED_REQUEST);
        let json = body_json(resp).await;
        let message = json["message"].as_str().unwrap();
        assert!(message.contains("acme.my.salesforce.com"), "{message}");
        assert!(
            message.contains("acme--dev.sandbox.my.salesforce.com"),
            "{message}"
        );
        assert!(
            message.contains(crate::connect::SERVICE_ID_HEADER),
            "{message}"
        );
        assert_eq!(json["services"].as_array().unwrap().len(), 2);
    }

    /// Two accounts of the SAME org share a bound host. The agent's fix is one
    /// URL either way, so the message must collapse to the single-host form
    /// (and not read "bound to acme, acme").
    #[tokio::test]
    async fn service_host_mismatch_dedupes_a_shared_bound_host() {
        let connections = vec![
            choice("conn_jane", "salesforce", Some("acme.my.salesforce.com")),
            choice("conn_bob", "salesforce", Some("acme.my.salesforce.com")),
        ];
        let resp: Response<TestBody> = service_host_mismatch(
            "wrong.my.salesforce.com",
            "/services/data/v60.0/query",
            &connections,
        );
        let json = body_json(resp).await;
        let message = json["message"].as_str().unwrap();
        assert!(
            message.contains("https://acme.my.salesforce.com/services/data/v60.0/query"),
            "{message}"
        );
        assert_eq!(
            message.matches("acme.my.salesforce.com").count(),
            2,
            "named once as the bound host and once in the URL, never listed twice: {message}"
        );
        // Both accounts still ride along for the header-pinning protocol.
        assert_eq!(json["services"].as_array().unwrap().len(), 2);
    }

    /// A fail-closed connection (no stored host) must not be handed a guess:
    /// the guidance is to reconnect, and the choice carries no `host` key.
    #[tokio::test]
    async fn service_host_mismatch_without_bound_host_asks_to_reconnect() {
        let connections = vec![choice("conn_jf", "jfrog-artifactory", None)];
        let resp: Response<TestBody> =
            service_host_mismatch("other.jfrog.io", "/artifactory/api/npm/npm/", &connections);
        assert_eq!(resp.status(), StatusCode::MISDIRECTED_REQUEST);
        let json = body_json(resp).await;
        let message = json["message"].as_str().unwrap();
        assert!(message.contains("reconnect"), "{message}");
        assert!(!message.contains("https://"), "no URL to copy: {message}");
        assert!(
            json["services"][0].get("host").is_none(),
            "an absent host must be absent from the wire, not null"
        );
    }

    /// The `host` field is opt-in on the wire: choices without one serialize
    /// exactly as before, so the existing 409/404 bodies and the
    /// `x-onecli-services` header are unchanged for non-gated providers.
    #[test]
    fn connection_choice_without_host_serializes_as_before() {
        let json = serde_json::to_value(choice("conn_1", "gmail", None)).unwrap();
        let mut keys: Vec<&str> = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["display_name", "id", "label", "provider"]);
    }

    #[test]
    fn service_host_mismatch_axum_matches_forward_variant() {
        let connections = vec![choice(
            "conn_sf",
            "salesforce",
            Some("acme.my.salesforce.com"),
        )];
        let resp = service_host_mismatch_axum("wrong.my.salesforce.com", "/", &connections);
        assert_eq!(resp.status(), StatusCode::MISDIRECTED_REQUEST);
        assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");
        assert_eq!(
            resp.headers().get("content-type").unwrap(),
            "application/json"
        );
    }

    /// The cleartext refusal is a non-retryable 403 whose https form keeps the
    /// host, a non-default port and the path, and never the query, which can
    /// hold a key.
    #[test]
    fn cleartext_refusal_drops_the_query() {
        let resp = cleartext_refused_axum(
            "api.example.com",
            "api.example.com:80",
            "/v1/x?key=secret&a=1",
        );
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(resp.headers().get("x-should-retry").unwrap(), "false");
        let body = cleartext_refused_json(
            "api.example.com",
            "api.example.com:80",
            "/v1/x?key=secret&a=1",
        );
        assert_eq!(body["error"], ERROR_CLEARTEXT_REFUSED);
        assert_eq!(body["host"], "api.example.com");
        assert_eq!(body["https_url"], "https://api.example.com/v1/x");
        assert!(!body.to_string().contains("secret"), "{body}");
        assert_eq!(https_url_of("h:8080", ""), "https://h:8080/");
        assert_eq!(https_url_of("h", "/?q=1"), "https://h/");
    }
}

//! MITM TLS interception: terminate TLS with the client using a generated
//! leaf certificate, then forward HTTP requests to the real upstream server.
//!
//! Rules (injection + policy) are re-resolved from cache on each HTTP request
//! so that changes (e.g., adding a secret) take effect immediately without
//! requiring the agent to reconnect.

use std::sync::Arc;

use anyhow::{Context, Result};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rustls::server::Acceptor;
use rustls::AlertDescription;
use std::fmt;
use std::io::ErrorKind;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_rustls::server::TlsStream;
use tokio_rustls::{LazyConfigAcceptor, TlsConnector};
use tracing::{debug, info, warn};

use crate::connect::PolicyEngineExt as _;
use crate::connect::{self, AppConnectionResult, PolicyEngine, ServiceChoice};
use approval::ApprovalStore;
use ca::CertificateAuthority;
use cache::CacheStore;
use common::exec_run::ExecRun;
use common::service_ref::ServiceRef;
use inject::InjectionRule;

use super::forward;
use super::kept;
use super::response;
use context::ProxyContext;

/// Cap on the client-side TLS handshake inside a tunnel.
const TLS_HANDSHAKE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Typed error context for TLS handshake failures with the client.
#[derive(Debug)]
struct TlsHandshakeWithClient;

impl fmt::Display for TlsHandshakeWithClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("TLS handshake with client")
    }
}

impl std::error::Error for TlsHandshakeWithClient {}

/// How a client ended the connection after it was sent the gateway's
/// certificate and before it asked for anything.
#[derive(Debug, PartialEq)]
enum Ended {
    /// It said that it does not accept the certificate.
    ///
    /// `DecryptError` is the refusal of a client that trusts another CA of a
    /// gateway, such as the one before a change: every such CA has the same
    /// name, so the client finds the issuer and then the signature does not
    /// verify.
    Refused(AlertDescription),
    /// It closed the connection and gave no reason. On a certificate it does
    /// not trust, Node does this in the handshake, and git on Debian and
    /// Ubuntu right after it: its TLS library checks the certificate last.
    /// So does a client that gives up.
    Left,
}

impl Ended {
    /// `None` when the handshake failed for another reason.
    fn from_error(error: &std::io::Error) -> Option<Self> {
        let tls = error.get_ref().and_then(|e| e.downcast_ref());
        match (tls, error.kind()) {
            (
                Some(rustls::Error::AlertReceived(
                    alert @ (AlertDescription::UnknownCA
                    | AlertDescription::DecryptError
                    | AlertDescription::BadCertificate
                    | AlertDescription::CertificateUnknown
                    | AlertDescription::CertificateExpired
                    | AlertDescription::UnsupportedCertificate),
                )),
                _,
            ) => Some(Self::Refused(*alert)),
            (
                None,
                ErrorKind::UnexpectedEof | ErrorKind::ConnectionReset | ErrorKind::BrokenPipe,
            ) => Some(Self::Left),
            _ => None,
        }
    }

    /// The metrics: one structured event per handshake, so a log pipeline can
    /// count the agents that do not trust the CA.
    fn log(&self, hostname: &str) {
        match self {
            Self::Refused(alert) => warn!(
                metric = "client_refused_certificate",
                host = %hostname,
                alert = ?alert,
                "a client refused the gateway's certificate"
            ),
            Self::Left => warn!(
                metric = "client_left_at_certificate",
                host = %hostname,
                "a client hung up on the gateway's certificate"
            ),
        }
    }
}

/// Why a handshake with a client failed, and how the client ended it when it
/// had the certificate by then.
type FailedHandshake = (std::io::Error, Option<Ended>);

/// The TLS handshake with a client. Its hello is read first, so a client that
/// leaves before it saw a certificate is not taken for one that left on it.
async fn accept_client<IO>(
    client_io: IO,
    server_config: Arc<rustls::ServerConfig>,
) -> Result<TlsStream<IO>, FailedHandshake>
where
    IO: AsyncRead + AsyncWrite + Unpin,
{
    let hello = LazyConfigAcceptor::new(Acceptor::default(), client_io)
        .await
        .map_err(|error| (error, None))?;
    hello.into_stream(server_config).await.map_err(|error| {
        let ended = Ended::from_error(&error);
        (error, ended)
    })
}

/// Terminate TLS with the client, then forward each HTTP request through
/// [`forward::forward_request`] with freshly resolved rules from cache.
#[allow(clippy::too_many_arguments)]
pub async fn mitm(
    upgraded: hyper::upgrade::Upgraded,
    // Marked by the client's socket, for a WebSocket's idle limit.
    activity: Arc<super::relay::Activity>,
    host: &str,
    ca: &CertificateAuthority,
    http_client: reqwest::Client,
    // Upstream TLS for the WebSocket leg, already resolved against the
    // operator's skip-verify configuration at CONNECT time.
    ws_connector: TlsConnector,
    // The service the CONNECT's proxy username names for every request of this
    // tunnel (`inject::ProxyCredential::service_id`).
    proxy_user_pin: Option<Arc<str>>,
    // The run of a command the CONNECT's proxy username says every request
    // of this tunnel belongs to (`inject::ProxyCredential::exec_run`).
    exec_run: Option<Arc<ExecRun>>,
    cache: Arc<dyn CacheStore>,
    proxy_ctx: Arc<ProxyContext>,
    approval_store: Arc<dyn ApprovalStore>,
    policy_engine: Arc<PolicyEngine>,
) -> Result<()> {
    let hostname = common::util::strip_port(host);

    let server_config = ca.server_config_for_host(hostname)?;

    let client_io = TokioIo::new(upgraded);
    // Bounded because a client that opens a tunnel and then never speaks would
    // otherwise hold this task forever — and, once the drain is waiting on it,
    // hold the whole shutdown to its deadline.
    let tls_stream = tokio::time::timeout(
        TLS_HANDSHAKE_TIMEOUT,
        accept_client(client_io, server_config),
    )
    .await
    .context("TLS handshake with client timed out")?
    .map_err(|(error, ended)| {
        if let Some(ended) = ended {
            ended.log(hostname);
        }
        error
    })
    .context(TlsHandshakeWithClient)?;
    debug!(host = %hostname, "TLS handshake with client succeeded");

    let host_owned = host.to_string();
    let io = TokioIo::new(tls_stream);
    let asked = Arc::new(AtomicBool::new(false));
    let asking = Arc::clone(&asked);

    let conn = http1::Builder::new()
        .preserve_header_case(true)
        .title_case_headers(true)
        .serve_connection(
            io,
            service_fn(move |mut req: hyper::Request<hyper::body::Incoming>| {
                asking.store(true, Ordering::Relaxed);
                let host = host_owned.clone();
                let client = http_client.clone();
                let ws_tls = ws_connector.clone();
                let cache = Arc::clone(&cache);
                let ctx = Arc::clone(&proxy_ctx);
                let approvals = Arc::clone(&approval_store);
                let engine = Arc::clone(&policy_engine);
                let proxy_user_pin = proxy_user_pin.clone();
                let exec_run = exec_run.clone();
                let activity = Arc::clone(&activity);
                async move {
                    super::request_path::settle(&mut req);
                    let is_ws = super::websocket::is_websocket_upgrade(&req);
                    let service_id = connect::extract_service_id(req.headers());
                    let pins = connect::ServicePins {
                        header: service_id.as_deref(),
                        proxy_user: proxy_user_pin.as_deref(),
                    };
                    // Kept for a transport failure, which answers after `req`
                    // has been consumed by the forward.
                    let failed = FailedRequest::of(&req);
                    let hostname = common::util::strip_port(&host);
                    // A client reads a refusal in its service's own format,
                    // which is told from the request.
                    let shape = crate::service_answer::Shape::of(hostname, &req);

                    // Re-resolve rules from cache on each request so that
                    // secret/rule changes take effect without a reconnect.
                    let resolved =
                        resolve_rules(&ctx, hostname, &engine, &*cache, pins, Some(&failed.path))
                            .await;
                    let answer = match resolved_or_answer(resolved, &ctx, &host, &failed) {
                        Ok(resolved) if is_ws => {
                            let rules = &resolved.rules;
                            let effective_host = rules.rewrite_host.as_deref().unwrap_or(&host);
                            match super::websocket::handle_websocket(
                                req,
                                effective_host, // forward target (may be host-rewritten)
                                hostname,       // policy_host: pre-rewrite host the rules match
                                rules,
                                &cache,
                                &engine,
                                &ctx,
                                &ws_tls,
                                &activity,
                            )
                            .await
                            {
                                Ok(resp) => resolved.advertised(resp),
                                Err(e) => {
                                    warn!(host = %host, error = ?e, "WebSocket handler failed");
                                    transport_failure_response(rules, &ctx, hostname, &failed, &e)
                                }
                            }
                        }
                        Ok(resolved) => {
                            let origin = kept::Origin {
                                door: &kept::Door::Tunnel,
                                authority: &host,
                                proxy_user_pin: proxy_user_pin.as_deref(),
                                exec_run: exec_run.as_deref(),
                            };
                            forward_resolved(
                                req,
                                &host,
                                &resolved,
                                client,
                                &*cache,
                                &ctx,
                                &approvals,
                                &engine,
                                &failed,
                                kept::Entry::Agent(origin),
                            )
                            .await
                        }
                        Err(answer) => *answer,
                    };
                    // git shows only a text refusal: the gateway's own answer
                    // to a clone, fetch or push is put in its words. Every
                    // other client's is put in its service's format.
                    let answer = crate::git_answer::readable(
                        failed.method.as_str(),
                        &failed.path,
                        || crate::git_answer::remote_url("https", &host),
                        answer,
                    )
                    .await;
                    Ok::<_, anyhow::Error>(crate::service_answer::readable(shape, answer).await)
                }
            }),
        )
        .with_upgrades();
    tokio::pin!(conn);

    let mut shutdown_signal = shutdown::subscribe();

    // The tunnel carries real HTTP, so it drains like any other connection:
    // the request in flight when the signal lands still gets its response.
    tokio::select! {
        result = conn.as_mut() => {
            if !asked.load(Ordering::Relaxed) {
                Ended::Left.log(hostname);
            }
            result.context("serving MITM connection")
        }
        _ = shutdown_signal.wait() => {
            conn.as_mut().graceful_shutdown();
            conn.await.context("draining MITM connection")
        }
    }
}

/// Pre-computed data for token endpoint interception responses. The token is
/// a copy of an injection value, so it is a [`inject::Secret`] too: printed
/// redacted and wiped on drop.
#[derive(Debug)]
pub struct InterceptToken {
    pub access_token: inject::Secret,
    pub expires_in: i64,
}

/// What a transport-failure answer needs to know about the request it
/// answers, captured before the forward consumes it.
struct FailedRequest {
    method: hyper::Method,
    path: String,
    start: std::time::Instant,
}

impl FailedRequest {
    fn of<B>(req: &hyper::Request<B>) -> Self {
        Self {
            method: req.method().clone(),
            path: req
                .uri()
                .path_and_query()
                .map_or_else(|| "/".to_string(), |pq| pq.to_string()),
            start: std::time::Instant::now(),
        }
    }
}

/// The rules one request goes with, and the services its answer names.
struct Resolved {
    rules: Box<ResolvedRules>,
    app_connections: Vec<db::AppConnectionRow>,
    /// Custom secrets colliding on a slot on this host, advertised in
    /// `x-onecli-services` next to the app connections.
    secret_choices: Vec<ServiceChoice>,
}

impl Resolved {
    /// `resp` with what every answer to a resolved request carries: the
    /// services the request could have named, and whether a credential was
    /// left out because it could not be read.
    fn advertised<B>(&self, mut resp: hyper::Response<B>) -> hyper::Response<B> {
        connect::inject_services_header(&mut resp, &self.app_connections, &self.secret_choices);
        connect::mark_credential_unavailable(&mut resp, self.rules.credential_skipped);
        resp
    }
}

/// What a request's resolution gives the forward, or the answer the request
/// gets when it cannot be forwarded: more than one service fits it, the one
/// it names is not there, its connection needs a new sign-in, or its
/// session stopped. Boxed: an answer is large beside the rules' box.
fn resolved_or_answer(
    resolved: Result<ResolveResult, connect::ConnectError>,
    ctx: &ProxyContext,
    host: &str,
    request: &FailedRequest,
) -> Result<Resolved, Box<hyper::Response<super::hooks::ForwardResponseBody>>> {
    let answer = match resolved {
        Ok(ResolveResult::Resolved {
            rules,
            app_connections,
            secret_choices,
        }) => {
            return Ok(Resolved {
                rules,
                app_connections,
                secret_choices,
            })
        }
        Ok(ResolveResult::Ambiguous(connections)) => response::multiple_services(&connections),
        Ok(ResolveResult::MultipleProviders(connections)) => {
            response::multiple_services(&connections)
        }
        Ok(ResolveResult::NotFound {
            service_id: cid,
            connections,
        }) => response::service_not_found(&cid, &connections),
        // Answered here, before policy and any approval hold:
        // approving the request could only forward a dead token.
        Ok(ResolveResult::NeedsReconnect(connection)) => {
            info!(host = %host, connection_id = %connection.id, provider = %connection.provider, "connection needs reconnect; request not forwarded");
            super::hooks::record_needs_reconnect(
                ctx,
                common::util::strip_port(host),
                request.method.as_str(),
                &request.path,
                request.start,
            );
            response::service_needs_reconnect(&connection, ctx.workspace_id.as_deref())
        }
        // The session ended or ran out inside a connection
        // that was accepted. Said in so many words, with the
        // connection closed: a 502 here reads as the
        // upstream's trouble, and an agent retries it for ever.
        Err(connect::ConnectError::StoppedSession | connect::ConnectError::InvalidToken) => {
            warn!(host = %host, "session over mid-connection; request not forwarded");
            response::session_over()
        }
        // Paused, not over: its starter cannot use the
        // vault now, and the session works again when it
        // can. Told so, in the API's own code.
        Err(connect::ConnectError::PausedSession) => {
            warn!(host = %host, "session paused mid-connection; request not forwarded");
            response::session_paused()
        }
        Err(e) => {
            warn!(host = %host, error = ?e, "rule resolution failed mid-session");
            response::resolution_failed()
        }
    };
    Err(Box::new(answer))
}

/// Forward one resolved request and answer it: the upstream's answer or the
/// gateway's own, with the services it could have named, or the answer a
/// request that could not be delivered gets.
#[allow(clippy::too_many_arguments)]
async fn forward_resolved<B: forward::RequestBody>(
    req: hyper::Request<B>,
    host: &str,
    resolved: &Resolved,
    client: reqwest::Client,
    cache: &dyn CacheStore,
    ctx: &ProxyContext,
    approvals: &Arc<dyn ApprovalStore>,
    engine: &PolicyEngine,
    failed: &FailedRequest,
    entry: kept::Entry<'_>,
) -> hyper::Response<super::hooks::ForwardResponseBody> {
    let rules = &resolved.rules;
    let hostname = common::util::strip_port(host);
    let forwarded = forward::forward_request(
        req,
        rules.rewrite_host.as_deref().unwrap_or(host), // forward target (may be host-rewritten)
        hostname, // policy_host: pre-rewrite host the rules were assembled from
        "https",
        client,
        rules,
        cache,
        ctx,
        approvals,
        engine,
        entry,
    )
    .await;
    match forwarded {
        Ok(resp) => resolved.advertised(resp),
        Err(e) => {
            warn!(host = %host, error = ?e, "request forwarding failed");
            transport_failure_response(rules, ctx, hostname, failed, &e)
        }
    }
}

/// Send a kept call that came in through a tunnel, now that a person
/// approved it: resolved again from its session's row, never a token, and
/// forwarded as the tunnel forwards a request. The answer is as the tunnel
/// would give it, less git's wording: a git request is never kept.
pub async fn send_kept(
    call: &kept::Call,
    session: &db::SessionRow,
    approved: &kept::Approved,
    client: reqwest::Client,
    cache: &dyn CacheStore,
    approvals: &Arc<dyn ApprovalStore>,
    engine: &PolicyEngine,
) -> Result<hyper::Response<super::hooks::ForwardResponseBody>> {
    let req = call.request()?;
    let ctx = ProxyContext::without_token(
        &session.organization_id,
        &session.workspace_id,
        &session.id,
        &session.name,
        session.unclaimed_until_ms,
    );
    let service_id = connect::extract_service_id(req.headers());
    let pins = connect::ServicePins {
        header: service_id.as_deref(),
        proxy_user: call.proxy_user_pin.as_deref(),
    };
    let failed = FailedRequest::of(&req);
    let host = call.authority.as_str();
    let resolved = resolve_rules_of(
        session,
        common::util::strip_port(host),
        engine,
        cache,
        pins,
        Some(&failed.path),
    )
    .await;
    Ok(match resolved_or_answer(resolved, &ctx, host, &failed) {
        Ok(resolved) => {
            forward_resolved(
                req,
                host,
                &resolved,
                client,
                cache,
                &ctx,
                approvals,
                engine,
                &failed,
                kept::Entry::Approved(approved),
            )
            .await
        }
        Err(answer) => *answer,
    })
}

/// The response for a request that could not be delivered upstream at all
/// (DNS, connect, TLS, or an in-flight transport error).
///
/// When the request went to a host none of the session's selected host-gated
/// connections is bound to, THAT is the explanation the agent needs (often a
/// placeholder hostname that does not resolve), so answer
/// with the bound host(s), and record it in the activity feed like every
/// other guidance answer. Otherwise, a failure to reach the upstream says so
/// (`upstream_unreachable`); anything else keeps the generic 502.
fn transport_failure_response<S>(
    rules: &ResolvedRules,
    proxy_ctx: &ProxyContext,
    hostname: &str,
    request: &FailedRequest,
    error: &anyhow::Error,
) -> hyper::Response<response::ForwardBody<S>> {
    match rules.host_mismatch.as_deref() {
        Some(connections) => {
            super::hooks::record_host_mismatch_failure(
                proxy_ctx,
                hostname,
                request.method.as_str(),
                &request.path,
                request.start,
            );
            response::service_host_mismatch(hostname, &request.path, connections)
        }
        None => match undelivered(error) {
            Some(closed_during_handshake) => {
                forward::undelivered_response(closed_during_handshake, hostname)
            }
            None => response::resolution_failed(),
        },
    }
}

/// For a request that never reached the upstream, whether the upstream
/// closed the TLS handshake on it. That is the upstream client's failed send
/// (`reqwest`) or a WebSocket upgrade's failed connect. `None` when `error`
/// is a local failure before either (buffering the request body, preparing a
/// condition match).
fn undelivered(error: &anyhow::Error) -> Option<bool> {
    let send = error
        .chain()
        .find_map(|e| e.downcast_ref::<reqwest::Error>());
    send.map(forward::closed_during_handshake).or_else(|| {
        error
            .downcast_ref::<super::websocket::UpstreamUnreached>()
            .map(|unreached| unreached.closed_during_handshake)
    })
}

/// Per-request resolved rules, bundled for passing to `forward_request`.
#[derive(Debug)]
pub struct ResolvedRules {
    pub injection_rules: Vec<InjectionRule>,
    /// The LLM keys this request may move to, in order, when the provider
    /// refuses the one in `injection_rules` for a reason of the key's own
    /// (`crate::llm_chain`). Empty for a request that named a key, or whose
    /// provider has one key here.
    pub llm_fallbacks: Vec<InjectionRule>,
    /// Connections whose credential is minted only after the request is
    /// allowed (`connect::PendingInjection`). Their rules are NOT yet in
    /// `injection_rules`, so use [`Self::injects`] — never
    /// `injection_rules.is_empty()` — to ask whether a credential is in play.
    pub pending_injections: Vec<crate::connect::PendingInjection>,
    /// The source values among the injected credentials
    /// (`ConnectResponse::source_values`): what an upstream refusal drops.
    pub source_values: Vec<crate::connect::SourceValue>,
    /// What the vault holds for this host that the session cannot use
    /// (`ConnectResponse::not_in_session`).
    pub not_in_session: Option<crate::connect::OutOfSession>,
    /// The session's services for this host that the vault's permissions
    /// withhold (`ConnectResponse::withheld`).
    pub withheld: Vec<crate::connect::Withheld>,
    /// A secret of the session for this host could not be read: its id
    /// (`ConnectResponse::credential_unavailable`).
    pub credential_unavailable: Option<String>,
    /// Some selected secret for this host could not be produced, even if
    /// another injected (`ConnectResponse::credential_skipped`): the response
    /// carries `X-OneCLI-Credential: unavailable`.
    pub credential_skipped: bool,
    /// Ready-to-use interception data when the resolved connection has a
    /// cached token that should be served instead of forwarding.
    pub intercept_token: Option<InterceptToken>,
    /// Normalized plan name for quota enforcement ("free", "pro", "team").
    pub plan: String,
    /// Rewritten upstream host (e.g., Datadog us5 → api.us5.datadoghq.com).
    pub rewrite_host: Option<String>,
    /// Display label of the app connection used (e.g., email address for OAuth accounts).
    pub connection_label: Option<String>,
    /// Provider-specific request finalizer resolved from the app connection.
    /// When set, takes precedence over the host-based finalizer lookup.
    pub finalizer: Option<apps::RequestFinalizer>,
    /// Provider-specific body transform resolved from the app connection.
    /// The handler decides per-request whether to act.
    pub body_transform: Option<apps::BodyTransform>,
    /// Per-agent resource policy (e.g. Dropbox folder allowlist) for the
    /// connection serving this host. Consumed by the cloud request guard to
    /// enforce an access limit; `None` in the common, unrestricted case.
    pub access_limit: Option<serde_json::Value>,
    /// Id of the app connection that won injection for this request; `None`
    /// when no connection serves it (secret/vault/uncredentialed traffic, the
    /// non-serving wipe, or a swallowed escalation). Same attribution law as
    /// `access_limit`. `Target::Connection` policy decisions bind to it.
    pub winning_connection_id: Option<String>,
    /// Which sign-in that winning connection's credential belongs to
    /// ([`db::AppConnectionRow::account_version`]); 0 when none won.
    pub winning_account_version: i32,
    /// Provider of that winning connection (`github-app`, not the `github`
    /// its shared host resolves to). Request logs are labelled with it, so
    /// two apps on one host stay distinguishable in the activity feed. Same
    /// attribution law as `winning_connection_id`.
    pub winning_provider: Option<String>,
    /// The `githubOrgAccess` record of the winning connection (as of the
    /// connect cache), set only when it is the GitHub OAuth connection (see
    /// `github_org_access::record_for`). Advisory: it lets the hot path skip a
    /// write the database would also have skipped.
    pub github_org_access: Option<serde_json::Value>,
    /// The published new-model policy rules for this connection (from
    /// `ConnectResponse`), passed to the enforce seam. Empty when the
    /// engine is off, or before the org is backfilled.
    pub policy_rules_v2: db::PolicyV2Rules,
    /// The apps this connection's workspace may reach (from `ConnectResponse`), for
    /// the per-request availability pre-check. Unrestricted (all available) in
    /// OSS, when the org is "open", or when enforcement is off.
    pub reachable_apps: db::ReachableApps,
    /// Selected host-gated connections that refused THIS request because it
    /// went to a host other than their bound one (`AppConnectionResult::
    /// HostMismatch`), each annotated with that host. Set only when nothing
    /// else injected. Informational: the request still forwards; when it then
    /// fails in a way the mismatch explains (transport failure, an auth-class
    /// upstream response), the failure is answered with these choices instead
    /// of a misleading generic error.
    pub host_mismatch: Option<Vec<crate::connect::ServiceChoice>>,
}

impl ResolvedRules {
    /// Whether a credential will be injected into this request — including one
    /// still waiting to be minted.
    ///
    /// This is the enforce-deny carve's input: answering "no" makes the traffic
    /// unmanaged and exempts it from deny-defaults, so a deferred credential
    /// that read as "none" would quietly let blocked requests through.
    pub fn injects(&self) -> bool {
        !self.injection_rules.is_empty() || !self.pending_injections.is_empty()
    }

    /// The app connection that won injection, at the sign-in it was resolved
    /// with.
    #[must_use]
    pub fn winning_connection(&self) -> Option<ServiceRef> {
        self.winning_connection_id
            .as_deref()
            .map(|id| ServiceRef::app_connection(id).at(self.winning_account_version))
    }
}

/// Result of per-request rule resolution including app connection disambiguation.
// `Resolved` is the large, common variant; this value is built once per request
// and consumed immediately, so boxing it would only add a hot-path allocation.
#[allow(clippy::large_enum_variant)]
enum ResolveResult {
    /// Rules resolved successfully, with the raw app connections for the response header.
    Resolved {
        /// Boxed: `ResolvedRules` is large, so inlining it makes this variant
        /// dwarf the others (`clippy::large_enum_variant`). `Deref` keeps the box
        /// transparent at the use sites.
        rules: Box<ResolvedRules>,
        app_connections: Vec<db::AppConnectionRow>,
        /// Custom secrets colliding on a slot on this host, advertised in
        /// `x-onecli-services` next to the app connections.
        secret_choices: Vec<ServiceChoice>,
    },
    /// Multiple connections exist and no header was provided.
    Ambiguous(Vec<ServiceChoice>),
    /// Multiple providers match the same request path.
    MultipleProviders(Vec<ServiceChoice>),
    /// The requested connection ID was not found.
    NotFound {
        service_id: String,
        connections: Vec<ServiceChoice>,
    },
    /// The connection serving this request must be reconnected by the user.
    NeedsReconnect(ServiceChoice),
}

/// Resolve injection + policy rules from cache, with per-request app connection
/// disambiguation. Secret and app-connection rules are both path-scoped and are
/// merged per request (`inject::merge_injection_rules`).
async fn resolve_rules(
    ctx: &ProxyContext,
    hostname: &str,
    engine: &PolicyEngine,
    cache: &dyn CacheStore,
    pins: connect::ServicePins<'_>,
    request_path: Option<&str>,
) -> Result<ResolveResult, crate::connect::ConnectError> {
    let workspace_id = ctx.workspace_id.as_deref().ok_or_else(|| {
        crate::connect::ConnectError::Internal(anyhow::anyhow!("MITM session missing workspace_id"))
    })?;
    let organization_id = ctx.organization_id.as_deref().ok_or_else(|| {
        crate::connect::ConnectError::Internal(anyhow::anyhow!(
            "MITM session missing organization_id"
        ))
    })?;
    let session_id = ctx.session_id.as_deref().ok_or_else(|| {
        crate::connect::ConnectError::Internal(anyhow::anyhow!("MITM session missing session_id"))
    })?;
    // The key the request names is read, even one the cached answer left
    // unread because no request had named it. Only the pin that stands
    // (`ServicePins::named`): a proxy username the header overrides names
    // a key this request does not go with, so it is never waited on.
    let named: Vec<&str> = pins.named().into_iter().collect();
    let resp = connect::resolve_from_cache_naming(
        connect::CachedSession {
            organization_id,
            workspace_id,
            session_id,
            token: &ctx.session_token,
        },
        hostname,
        engine,
        cache,
        &named,
    )
    .await?;
    assemble_rules(
        resp,
        organization_id,
        workspace_id,
        session_id,
        hostname,
        engine,
        cache,
        pins,
        request_path,
    )
    .await
}

/// [`resolve_rules`] for a kept call the gateway sends itself. What its
/// session resolves to is read from the database by the session's row, as
/// the release of a held request reads it (`connect::release_check`): never
/// from the cache, and never by a token.
async fn resolve_rules_of(
    session: &db::SessionRow,
    hostname: &str,
    engine: &PolicyEngine,
    cache: &dyn CacheStore,
    pins: connect::ServicePins<'_>,
    request_path: Option<&str>,
) -> Result<ResolveResult, crate::connect::ConnectError> {
    let named: Vec<&str> = pins.named().into_iter().collect();
    let resp = engine.resolve_naming(session, hostname, &named).await?;
    assemble_rules(
        resp,
        &session.organization_id,
        &session.workspace_id,
        &session.id,
        hostname,
        engine,
        cache,
        pins,
        request_path,
    )
    .await
}

/// One request's rules from what its session resolves to (`resp`), with
/// per-request app connection disambiguation.
#[allow(clippy::too_many_arguments)]
async fn assemble_rules(
    resp: connect::ConnectResponse,
    organization_id: &str,
    workspace_id: &str,
    session_id: &str,
    hostname: &str,
    engine: &PolicyEngine,
    cache: &dyn CacheStore,
    pins: connect::ServicePins<'_>,
    request_path: Option<&str>,
) -> Result<ResolveResult, crate::connect::ConnectError> {
    let service_id = pins.choose(&resp.injection_rules, &resp.app_connections);
    // A pin that names nothing here is refused before anything is chosen,
    // whatever else could serve the request.
    if let Some(connections) = connect::unknown_pin_choices(
        service_id,
        &resp.injection_rules,
        &resp.app_connections,
        hostname,
    ) {
        return Ok(ResolveResult::NotFound {
            service_id: service_id.unwrap_or("").to_string(),
            connections,
        });
    }

    // Custom secrets that fill the same slot are disambiguated first, so a
    // pin naming one never reaches the app resolver as an unknown id, and
    // `secrets_serve` below reflects only the secret that will inject.
    let rests = crate::llm_chain::rests(
        cache,
        organization_id,
        Some(session_id),
        &resp.injection_rules,
        std::time::SystemTime::now(),
    )
    .await;
    let selection = connect::select_secret_rules(
        resp.injection_rules,
        &resp.app_connections,
        hostname,
        request_path,
        service_id,
        &rests,
    );
    let (secret_rules, app_pin, secret_choices, llm_key_unread, llm_fallbacks) = match selection {
        connect::SecretSelection::Rules {
            rules,
            app_pin,
            advertised,
            unavailable,
            llm_fallbacks,
        } => (rules, app_pin, advertised, unavailable, llm_fallbacks),
        connect::SecretSelection::Ambiguous(connections) => {
            return Ok(ResolveResult::Ambiguous(connections));
        }
        connect::SecretSelection::NotFound(connections) => {
            return Ok(ResolveResult::NotFound {
                service_id: service_id.unwrap_or("").to_string(),
                connections,
            });
        }
    };
    let service_id = app_pin.as_deref();
    let mut app_rules: Vec<InjectionRule> = Vec::new();
    let mut pending_injections: Vec<crate::connect::PendingInjection> = Vec::new();
    let mut token_expires_at: Option<i64> = None;
    let mut rewrite_host: Option<String> = None;
    let mut connection_label: Option<String> = None;
    let mut finalizer: Option<apps::RequestFinalizer> = None;
    let mut body_transform: Option<apps::BodyTransform> = None;
    // Access limit of the connection that wins injection (if any).
    let mut access_limit: Option<serde_json::Value> = None;
    // Id of the connection that wins injection (if any) — rides with
    // `access_limit` under the same attribution law.
    let mut winning_connection_id: Option<String> = None;
    let mut winning_provider: Option<String> = None;
    let mut host_mismatch: Option<Vec<crate::connect::ServiceChoice>> = None;

    // Resolve app connections whenever any exist and MERGE their rules with
    // the secret rules. A shared host (e.g. www.googleapis.com) can carry
    // both an API-key secret (/youtube/*) and OAuth app connections
    // (/calendar/*, /drive/*); both rule sets are path-scoped and coexist —
    // a secret must not preempt the apps. When the secret rules
    // already serve this request's path, app-side escalations (ambiguity,
    // resolution errors) are best-effort no-ops rather than failures of a
    // request the secret alone satisfies. A pin that names nothing here
    // never gets this far: it was refused above.
    if !resp.app_connections.is_empty() {
        let secrets_serve = inject::rules_serve_path(&secret_rules, request_path);
        match engine
            .resolve_app_injection_for_request(
                &resp.app_connections,
                hostname,
                request_path,
                service_id,
                organization_id,
                workspace_id,
                cache,
            )
            .await
        {
            Ok(AppConnectionResult::Rules {
                rules,
                provider,
                token_expires_at: exp,
                rewrite_host: rh,
                connection_label: cl,
                finalizer: f,
                body_transform: bt,
                access_limit: sp,
                connection_id: cid,
                pending,
            }) => {
                app_rules = rules;
                pending_injections = pending;
                token_expires_at = exp;
                rewrite_host = rh;
                connection_label = cl;
                finalizer = f;
                body_transform = bt;
                access_limit = sp;
                winning_provider = cid.is_some().then_some(provider);
                winning_connection_id = cid;
            }
            Ok(AppConnectionResult::Ambiguous { connections }) => {
                if !secrets_serve {
                    return Ok(ResolveResult::Ambiguous(connections));
                }
                debug!(host = %hostname, "app connections ambiguous; secret rules serve this path");
            }
            Ok(AppConnectionResult::MultipleProviders { connections }) => {
                if !secrets_serve {
                    return Ok(ResolveResult::MultipleProviders(connections));
                }
                debug!(host = %hostname, "multiple providers match; secret rules serve this path");
            }
            Ok(AppConnectionResult::NotFound { connections }) => {
                if !secrets_serve {
                    return Ok(ResolveResult::NotFound {
                        service_id: service_id.unwrap_or("").to_string(),
                        connections,
                    });
                }
                debug!(host = %hostname, "requested connection not found; secret rules serve this path");
            }
            Ok(AppConnectionResult::NeedsReconnect { connection }) => {
                if !secrets_serve {
                    return Ok(ResolveResult::NeedsReconnect(connection));
                }
                debug!(host = %hostname, "connection needs reconnect; secret rules serve this path");
            }
            Ok(AppConnectionResult::NoConnections) => {}
            // Nothing injects, exactly as `NoConnections`; the choices ride
            // along so a downstream failure can be explained.
            Ok(AppConnectionResult::HostMismatch { connections }) => {
                host_mismatch = Some(connections);
            }
            Err(e) => {
                if !secrets_serve {
                    return Err(e);
                }
                warn!(host = %hostname, error = ?e, "app resolution failed; proceeding with secret rules");
            }
        }
    }

    // Build the intercept token only for providers that have intercept rules.
    // Scan the APP rules only: the intercept exists to answer token-refresh
    // POSTs for app connections (vertex-ai on oauth2.googleapis.com), so a
    // Bearer-shaped secret or vault credential on the same host must not
    // donate the token.
    let intercept_token = if apps::host_has_intercept_rules(hostname) {
        app_rules
            .iter()
            .find_map(|rule| {
                rule.injections.iter().find_map(|inj| match inj {
                    inject::Injection::SetHeader { name, value } if name == "authorization" => {
                        value
                            .expose()
                            .strip_prefix("Bearer ")
                            .map(inject::Secret::new)
                    }
                    _ => None,
                })
            })
            .map(|access_token| {
                let expires_in = token_expires_at
                    .map(|exp| {
                        let now = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .expect("system clock")
                            .as_secs() as i64;
                        (exp - now).max(0)
                    })
                    .unwrap_or(3600);
                InterceptToken {
                    access_token,
                    expires_in,
                }
            })
    } else {
        None
    };

    let injection_rules = inject::merge_injection_rules(app_rules, secret_rules);

    // A non-injecting alias host (login.salesforce.com): nothing can inject,
    // but the session's connection of the owning provider tells it where it
    // SHOULD have gone.
    let host_mismatch =
        host_mismatch.or_else(|| connect::alias_host_choices(&resp.alias_connections));

    let (credential_unavailable, credential_skipped) = connect::unread_for_request(
        resp.credential_unavailable,
        resp.credential_skipped,
        llm_key_unread,
    );
    Ok(ResolveResult::Resolved {
        rules: Box::new(ResolvedRules {
            injection_rules,
            llm_fallbacks,
            pending_injections,
            source_values: resp.source_values,
            policy_rules_v2: resp.policy_rules_v2,
            reachable_apps: resp.reachable_apps,
            not_in_session: resp.not_in_session,
            withheld: resp.withheld,
            credential_unavailable,
            credential_skipped,
            intercept_token,
            plan: resp.plan,
            rewrite_host,
            connection_label,
            finalizer,
            body_transform,
            access_limit,
            github_org_access: crate::github_org_access::record_for(
                &resp.app_connections,
                winning_connection_id.as_deref(),
            ),
            winning_account_version: connect::account_version_of(
                &resp.app_connections,
                winning_connection_id.as_deref(),
            ),
            winning_connection_id,
            winning_provider,
            host_mismatch,
        }),
        app_connections: resp.app_connections,
        secret_choices,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The session's token, and the session id its connect cache key names.
    const TOKEN: &str = "oc_agent_aaaaaaaaaaaa_0000000000000000000000000000000000000000000";
    const SESSION: &str = "s1";

    use crate::connect::{seed_app_injection_cache, ConnectResponse};
    use inject::{apply_injections, Injection};
    use rustls::pki_types::{pem::PemObject as _, CertificateDer, ServerName};
    use tokio::io::AsyncWriteExt as _;

    const HOST: &str = "www.googleapis.com";

    /// A handshake over memory between the gateway's CA and `client`: how the
    /// client ended it, if it failed.
    async fn handshake(
        client: rustls::ClientConfig,
        ca: &CertificateAuthority,
    ) -> Result<(), Option<Ended>> {
        let (near, far) = tokio::io::duplex(16 * 1024);
        let config = ca.server_config_for_host(HOST).expect("leaf");
        let connector = TlsConnector::from(Arc::new(client));
        let name = ServerName::try_from(HOST).expect("name");
        let (served, _) = tokio::join!(accept_client(near, config), connector.connect(name, far));
        served.map(|_| ()).map_err(|(_, ended)| ended)
    }

    async fn minted_ca() -> CertificateAuthority {
        ca::install_crypto_provider();
        let dir = std::env::temp_dir().join(format!("onecli-mitm-{}", uuid::Uuid::new_v4()));
        let ca = CertificateAuthority::load_or_generate(&dir)
            .await
            .expect("CA");
        std::fs::remove_dir_all(dir).expect("remove temp dir");
        ca
    }

    fn trusting(pem: &str) -> rustls::ClientConfig {
        let mut roots = rustls::RootCertStore::empty();
        roots
            .add(CertificateDer::from_pem_slice(pem.as_bytes()).expect("PEM"))
            .expect("root");
        rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth()
    }

    #[tokio::test]
    async fn a_client_that_does_not_trust_the_ca_is_told_apart() {
        let ours = minted_ca().await;
        let stranger = minted_ca().await;

        assert_eq!(
            handshake(trusting(&stranger.ca_cert_pem()), &ours).await,
            Err(Some(Ended::Refused(AlertDescription::DecryptError)))
        );

        let trusts_none = rustls::ClientConfig::builder()
            .with_root_certificates(rustls::RootCertStore::empty())
            .with_no_client_auth();
        assert_eq!(
            handshake(trusts_none, &ours).await,
            Err(Some(Ended::Refused(AlertDescription::UnknownCA)))
        );
        assert_eq!(
            handshake(trusting(&ours.ca_cert_pem()), &ours).await,
            Ok(())
        );
    }

    /// Node leaves without an alert. Only a client that had the certificate by
    /// then counts, not one that opened a tunnel and closed it unused.
    #[tokio::test]
    async fn a_client_that_hangs_up_counts_once_it_has_the_certificate() {
        let ours = minted_ca().await;
        let config = ours.server_config_for_host(HOST).expect("leaf");
        let mut hello = Vec::new();
        rustls::ClientConnection::new(
            Arc::new(trusting(&ours.ca_cert_pem())),
            ServerName::try_from(HOST).expect("name"),
        )
        .expect("client")
        .write_tls(&mut hello)
        .expect("hello");

        for (sent, ended) in [(&hello[..], Some(Ended::Left)), (&[], None)] {
            let (near, mut far) = tokio::io::duplex(16 * 1024);
            far.write_all(sent).await.expect("send");
            far.shutdown().await.expect("hang up");
            let (_, left) = accept_client(near, Arc::clone(&config))
                .await
                .expect_err("no client");
            assert_eq!(left, ended);
        }
    }

    fn ctx() -> ProxyContext {
        ProxyContext {
            workspace_id: Some("p1".to_string()),
            organization_id: Some("o1".to_string()),
            session_id: Some(SESSION.to_string()),
            session_name: None,
            session_token: TOKEN.to_string(),
            unclaimed_until_ms: None,
        }
    }

    fn app_conn(id: &str, provider: &str) -> db::AppConnectionRow {
        db::AppConnectionRow {
            id: id.to_string(),
            provider: provider.to_string(),
            scope: "workspace".to_string(),
            owner_org_id: "org_1".into(),
            credentials: None,
            label: None,
            metadata: None,
            access_limit: None,
            ..Default::default()
        }
    }

    fn header_rule(pattern: &str, value: &str) -> InjectionRule {
        InjectionRule {
            path_pattern: pattern.to_string(),
            injections: vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: value.to_string().into(),
            }],
            secret: None,
            llm: None,
            service: None,
            allow_plain_http: false,
        }
    }

    fn param_rule(pattern: &str, name: &str, value: &str) -> InjectionRule {
        InjectionRule {
            path_pattern: pattern.to_string(),
            injections: vec![Injection::SetParam {
                name: name.to_string(),
                value: value.to_string().into(),
            }],
            secret: None,
            llm: None,
            service: None,
            allow_plain_http: false,
        }
    }

    async fn seed_connect(
        store: &Arc<dyn CacheStore>,
        hostname: &str,
        secrets: Vec<InjectionRule>,
        connections: Vec<db::AppConnectionRow>,
    ) {
        let resp = ConnectResponse {
            injection_rules: secrets,
            app_connections: connections,
            workspace_id: Some("p1".to_string()),
            organization_id: Some("o1".to_string()),
            ..Default::default()
        };
        let key = crate::connect::connect_cache_key("o1", "p1", SESSION, hostname);
        crate::connect::seed_connect_cache(store.as_ref(), "o1", &key, TOKEN, &resp).await;
    }

    /// Seed the app-injection cache for a fixture connection (no
    /// access_limit → no cache-key suffix), labeled "Conn".
    async fn seed_app_injection(
        store: &Arc<dyn CacheStore>,
        conn_id: &str,
        provider: &str,
        hostname: &str,
        rules: Vec<InjectionRule>,
    ) {
        seed_app_injection_cache(
            store,
            "o1",
            "p1",
            &app_conn(conn_id, provider),
            hostname,
            rules,
            None,
            Some("Conn"),
        )
        .await;
    }

    fn applied_auth(path: &str, rules: &[InjectionRule]) -> (Option<String>, String) {
        let mut headers = hyper::HeaderMap::new();
        let mut request_path = path.to_string();
        apply_injections(&mut headers, &mut request_path, rules);
        let auth = headers
            .get("authorization")
            .map(|v| v.to_str().unwrap().to_string());
        (auth, request_path)
    }

    fn custom_rule(id: &str, scope: &str, value: &str) -> InjectionRule {
        InjectionRule {
            secret: Some(inject::secret_choice::SecretRef {
                id: id.to_string(),
                name: format!("Key {id}"),
                scope: scope.to_string(),
            }),
            ..header_rule("*", value)
        }
    }

    async fn resolve(store: &Arc<dyn CacheStore>, pin: Option<&str>, path: &str) -> ResolveResult {
        let pins = connect::ServicePins {
            header: pin,
            proxy_user: None,
        };
        resolve_pinned(store, pins, path).await
    }

    async fn resolve_pinned(
        store: &Arc<dyn CacheStore>,
        pins: connect::ServicePins<'_>,
        path: &str,
    ) -> ResolveResult {
        let engine = PolicyEngine::test_stub();
        resolve_rules(&ctx(), HOST, &engine, &**store, pins, Some(path))
            .await
            .unwrap()
    }

    fn proxy_user(pin: &str) -> connect::ServicePins<'_> {
        connect::ServicePins {
            header: None,
            proxy_user: Some(pin),
        }
    }

    #[tokio::test]
    async fn colliding_custom_secrets_escalate_then_pin_selects() {
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![
                custom_rule("s1", "workspace", "one"),
                custom_rule("s2", "workspace", "two"),
            ],
            vec![],
        )
        .await;

        let ResolveResult::Ambiguous(choices) = resolve(&store, None, "/x").await else {
            panic!("expected Ambiguous");
        };
        let ids: Vec<&str> = choices.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["s1", "s2"]);
        assert_eq!(choices[0].provider, "custom");
        assert_eq!(choices[0].label.as_deref(), Some("Key s1"));
        assert_eq!(choices[0].host.as_deref(), Some(HOST));

        let ResolveResult::Resolved {
            rules,
            secret_choices,
            ..
        } = resolve(&store, Some("s1"), "/x").await
        else {
            panic!("expected Resolved");
        };
        let (auth, _) = applied_auth("/x", &rules.injection_rules);
        assert_eq!(auth.as_deref(), Some("one"));
        assert_eq!(secret_choices.len(), 2, "both advertised");

        let ResolveResult::NotFound { service_id, .. } =
            resolve(&store, Some("foreign"), "/x").await
        else {
            panic!("expected NotFound");
        };
        assert_eq!(service_id, "foreign");
    }

    /// The proxy username's pin chooses among colliding secrets the way
    /// the header does, and a request's own header outranks it.
    #[tokio::test]
    async fn proxy_user_pin_selects_a_secret_and_the_header_outranks_it() {
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![
                custom_rule("s1", "workspace", "one"),
                custom_rule("s2", "workspace", "two"),
            ],
            vec![],
        )
        .await;

        let ResolveResult::Resolved { rules, .. } =
            resolve_pinned(&store, proxy_user("s2"), "/x").await
        else {
            panic!("expected Resolved");
        };
        assert_eq!(
            applied_auth("/x", &rules.injection_rules).0.as_deref(),
            Some("two")
        );

        let both = connect::ServicePins {
            header: Some("s1"),
            proxy_user: Some("s2"),
        };
        let ResolveResult::Resolved { rules, .. } = resolve_pinned(&store, both, "/x").await else {
            panic!("expected Resolved");
        };
        assert_eq!(
            applied_auth("/x", &rules.injection_rules).0.as_deref(),
            Some("one")
        );
    }

    /// One command reaches many hosts with one proxy username. Where the pin
    /// names none of the session's services, the call resolves as if unpinned:
    /// a collision still asks (409), and a lone connection still injects,
    /// where the same id in a header would answer `service_not_found`.
    #[tokio::test]
    async fn proxy_user_pin_naming_nothing_here_resolves_as_unpinned() {
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![
                custom_rule("s1", "workspace", "one"),
                custom_rule("s2", "workspace", "two"),
            ],
            vec![],
        )
        .await;
        assert!(matches!(
            resolve_pinned(&store, proxy_user("elsewhere"), "/x").await,
            ResolveResult::Ambiguous(_)
        ));

        seed_connect(
            &store,
            HOST,
            vec![],
            vec![app_conn("c1", "google-calendar")],
        )
        .await;
        seed_app_injection(
            &store,
            "c1",
            "google-calendar",
            HOST,
            vec![header_rule("/calendar/*", "Bearer cal")],
        )
        .await;
        let ResolveResult::Resolved { rules, .. } =
            resolve_pinned(&store, proxy_user("elsewhere"), "/calendar/v3/events").await
        else {
            panic!("expected Resolved");
        };
        assert_eq!(rules.winning_connection_id.as_deref(), Some("c1"));
        assert!(matches!(
            resolve(&store, Some("elsewhere"), "/calendar/v3/events").await,
            ResolveResult::NotFound { .. }
        ));
    }

    /// The header always stands. A session with ONE key for the host, and a
    /// header that names nothing: refused, never sent with that key.
    #[tokio::test]
    async fn a_header_pin_naming_nothing_is_refused_though_one_key_serves() {
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![custom_rule("s1", "workspace", "one")],
            vec![],
        )
        .await;
        // The control: with no pin, and with its own id, the key serves.
        for pin in [None, Some("s1")] {
            assert!(matches!(
                resolve(&store, pin, "/x").await,
                ResolveResult::Resolved { .. }
            ));
        }
        let ResolveResult::NotFound {
            service_id,
            connections,
        } = resolve(&store, Some("s-mistyped"), "/x").await
        else {
            panic!("a header naming nothing was not refused");
        };
        assert_eq!(service_id, "s-mistyped");
        // The answer lists what could have been named.
        assert_eq!(
            connections
                .iter()
                .map(|c| c.id.as_str())
                .collect::<Vec<_>>(),
            ["s1"]
        );
        // The proxy username's pin naming nothing here is still let go.
        assert!(matches!(
            resolve_pinned(&store, proxy_user("s-mistyped"), "/x").await,
            ResolveResult::Resolved { .. }
        ));
    }

    /// Two accounts of one app: the proxy username's pin picks one, with no header.
    #[tokio::test]
    async fn proxy_user_pin_selects_one_of_two_accounts() {
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![],
            vec![app_conn("c1", "gmail"), app_conn("c2", "gmail")],
        )
        .await;
        for (id, token) in [("c1", "Bearer one"), ("c2", "Bearer two")] {
            seed_app_injection(
                &store,
                id,
                "gmail",
                HOST,
                vec![header_rule("/gmail/*", token)],
            )
            .await;
        }
        assert!(matches!(
            resolve(&store, None, "/gmail/v1/users/me").await,
            ResolveResult::Ambiguous(_)
        ));

        let ResolveResult::Resolved { rules, .. } =
            resolve_pinned(&store, proxy_user("c2"), "/gmail/v1/users/me").await
        else {
            panic!("expected Resolved");
        };
        assert_eq!(rules.winning_connection_id.as_deref(), Some("c2"));
        assert_eq!(
            applied_auth("/gmail/v1/users/me", &rules.injection_rules)
                .0
                .as_deref(),
            Some("Bearer two")
        );
    }

    #[tokio::test]
    async fn workspace_custom_secret_shadows_org_without_pin() {
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![
                custom_rule("org", "organization", "org"),
                custom_rule("ws", "workspace", "ws"),
            ],
            vec![],
        )
        .await;
        let ResolveResult::Resolved { rules, .. } = resolve(&store, None, "/x").await else {
            panic!("expected Resolved");
        };
        assert_eq!(
            applied_auth("/x", &rules.injection_rules).0.as_deref(),
            Some("ws")
        );
        // A header naming nothing here is refused, colliding or not: the
        // header always stands.
        assert!(matches!(
            resolve(&store, Some("nope"), "/x").await,
            ResolveResult::NotFound { .. }
        ));
    }

    #[tokio::test]
    async fn secret_pin_does_not_break_app_resolution() {
        // A pin naming a custom secret is not handed to the app resolver, so
        // it never becomes an unknown-connection 404 on the app side.
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![InjectionRule {
                path_pattern: "/youtube/*".into(),
                ..custom_rule("s1", "workspace", "yt")
            }],
            vec![app_conn("c1", "google-calendar")],
        )
        .await;
        seed_app_injection(
            &store,
            "c1",
            "google-calendar",
            HOST,
            vec![header_rule("/calendar/*", "Bearer cal")],
        )
        .await;
        let ResolveResult::Resolved { rules, .. } =
            resolve(&store, Some("s1"), "/calendar/v3/x").await
        else {
            panic!("expected Resolved");
        };
        assert_eq!(
            applied_auth("/calendar/v3/x", &rules.injection_rules)
                .0
                .as_deref(),
            Some("Bearer cal")
        );
    }

    #[tokio::test]
    async fn untagged_llm_rules_are_untouched() {
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![header_rule("*", "a"), header_rule("*", "b")],
            vec![],
        )
        .await;
        let ResolveResult::Resolved { rules, .. } = resolve(&store, None, "/x").await else {
            panic!("expected Resolved");
        };
        assert_eq!(rules.injection_rules.len(), 2);
    }

    #[tokio::test]
    async fn coexisting_secret_and_app_rules_merge() {
        let engine = PolicyEngine::test_stub();
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![param_rule("/youtube/*", "key", "yt-key")],
            vec![app_conn("c1", "google-calendar")],
        )
        .await;
        seed_app_injection(
            &store,
            "c1",
            "google-calendar",
            HOST,
            vec![header_rule("/calendar/*", "Bearer cal")],
        )
        .await;

        // A calendar request gets the OAuth Bearer (the #428 fix)…
        let res = resolve_rules(
            &ctx(),
            HOST,
            &engine,
            &*store,
            connect::ServicePins::default(),
            Some("/calendar/v3/users/me/calendarList"),
        )
        .await
        .unwrap();
        let ResolveResult::Resolved { rules, .. } = res else {
            panic!("expected Resolved");
        };
        let (auth, path) =
            applied_auth("/calendar/v3/users/me/calendarList", &rules.injection_rules);
        assert_eq!(auth.as_deref(), Some("Bearer cal"));
        assert!(!path.contains("key=yt-key"));
        // …and the serving connection's label and provider are attributed:
        // its request-log rows name `google-calendar`, not the host.
        assert_eq!(rules.connection_label.as_deref(), Some("Conn"));
        assert_eq!(rules.winning_connection_id.as_deref(), Some("c1"));
        assert_eq!(rules.winning_provider.as_deref(), Some("google-calendar"));

        // A youtube request still gets the API key and no app metadata: the
        // Calendar connection won nothing, so it labels nothing.
        let res = resolve_rules(
            &ctx(),
            HOST,
            &engine,
            &*store,
            connect::ServicePins::default(),
            Some("/youtube/v3/search"),
        )
        .await
        .unwrap();
        let ResolveResult::Resolved { rules, .. } = res else {
            panic!("expected Resolved");
        };
        let (auth, path) = applied_auth("/youtube/v3/search", &rules.injection_rules);
        assert_eq!(auth, None);
        assert!(path.contains("key=yt-key"));
        assert!(rules.connection_label.is_none());
        assert!(rules.access_limit.is_none());
        assert!(rules.winning_connection_id.is_none());
        assert!(rules.winning_provider.is_none());
    }

    #[tokio::test]
    async fn ambiguity_swallowed_when_secrets_serve_the_path() {
        let engine = PolicyEngine::test_stub();
        let store = cache::in_memory();
        // Two same-provider connections make /gmail requests ambiguous.
        seed_connect(
            &store,
            HOST,
            vec![header_rule("/gmail/*", "ApiKey gmail-secret")],
            vec![app_conn("c1", "gmail"), app_conn("c2", "gmail")],
        )
        .await;

        // The secret serves /gmail — the ambiguity is a best-effort no-op.
        let res = resolve_rules(
            &ctx(),
            HOST,
            &engine,
            &*store,
            connect::ServicePins::default(),
            Some("/gmail/v1/users/me"),
        )
        .await
        .unwrap();
        let ResolveResult::Resolved { rules, .. } = res else {
            panic!("expected Resolved");
        };
        let (auth, _) = applied_auth("/gmail/v1/users/me", &rules.injection_rules);
        assert_eq!(auth.as_deref(), Some("ApiKey gmail-secret"));

        // With a secret that does NOT serve the path, ambiguity still escalates.
        seed_connect(
            &store,
            HOST,
            vec![param_rule("/youtube/*", "key", "yt-key")],
            vec![app_conn("c1", "gmail"), app_conn("c2", "gmail")],
        )
        .await;
        let res = resolve_rules(
            &ctx(),
            HOST,
            &engine,
            &*store,
            connect::ServicePins::default(),
            Some("/gmail/v1/users/me"),
        )
        .await
        .unwrap();
        assert!(matches!(res, ResolveResult::Ambiguous(_)));
    }

    #[tokio::test]
    async fn a_stale_connection_id_is_refused_though_a_secret_serves_the_path() {
        let engine = PolicyEngine::test_stub();
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![param_rule("/youtube/*", "key", "yt-key")],
            vec![app_conn("c1", "google-calendar")],
        )
        .await;

        // A stale explicit id on a secret-served path: refused. The call is
        // never sent with a credential the agent did not name.
        let res = resolve_rules(
            &ctx(),
            HOST,
            &engine,
            &*store,
            connect::ServicePins {
                header: Some("gone"),
                proxy_user: None,
            },
            Some("/youtube/v3/search"),
        )
        .await
        .unwrap();
        let ResolveResult::NotFound {
            service_id,
            connections,
        } = res
        else {
            panic!("a stale id was not refused");
        };
        assert_eq!(service_id, "gone");
        assert_eq!(
            connections
                .iter()
                .map(|c| c.id.as_str())
                .collect::<Vec<_>>(),
            ["c1"]
        );

        // On a path the secret does not serve, NotFound still escalates.
        let res = resolve_rules(
            &ctx(),
            HOST,
            &engine,
            &*store,
            connect::ServicePins {
                header: Some("gone"),
                proxy_user: None,
            },
            Some("/calendar/v3/events"),
        )
        .await
        .unwrap();
        assert!(matches!(res, ResolveResult::NotFound { .. }));
    }

    #[tokio::test]
    async fn intercept_token_comes_from_app_rules_only() {
        let engine = PolicyEngine::test_stub();
        let store = cache::in_memory();
        let host = "oauth2.googleapis.com";
        // A Bearer-shaped catch-all secret coexists with the vertex-ai app
        // connection on the intercept host; the intercepted token must be the
        // app's, not the secret's.
        seed_connect(
            &store,
            host,
            vec![header_rule("*", "Bearer secret-tok")],
            vec![app_conn("c1", "vertex-ai")],
        )
        .await;
        seed_app_injection(
            &store,
            "c1",
            "vertex-ai",
            host,
            vec![header_rule("/token*", "Bearer app-tok")],
        )
        .await;

        let res = resolve_rules(
            &ctx(),
            host,
            &engine,
            &*store,
            connect::ServicePins::default(),
            Some("/token"),
        )
        .await
        .unwrap();
        let ResolveResult::Resolved { rules, .. } = res else {
            panic!("expected Resolved");
        };
        let token = rules.intercept_token.expect("intercept token");
        assert_eq!(token.access_token, "app-tok");
        // Held as a Secret: a Debug of the rules shows no part of it.
        assert!(!format!("{token:?}").contains("app-tok"), "{token:?}");
    }

    #[tokio::test]
    async fn app_only_host_behavior_unchanged() {
        let engine = PolicyEngine::test_stub();
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![],
            vec![app_conn("c1", "google-calendar")],
        )
        .await;
        seed_app_injection(
            &store,
            "c1",
            "google-calendar",
            HOST,
            vec![header_rule("/calendar/*", "Bearer cal")],
        )
        .await;

        let res = resolve_rules(
            &ctx(),
            HOST,
            &engine,
            &*store,
            connect::ServicePins::default(),
            Some("/calendar/v3/events"),
        )
        .await
        .unwrap();
        let ResolveResult::Resolved { rules, .. } = res else {
            panic!("expected Resolved");
        };
        let (auth, _) = applied_auth("/calendar/v3/events", &rules.injection_rules);
        assert_eq!(auth.as_deref(), Some("Bearer cal"));
        assert_eq!(rules.connection_label.as_deref(), Some("Conn"));
    }

    #[tokio::test]
    async fn secret_only_resolution_keeps_rule_order() {
        // No app connections: resolution must not reorder the secrets — the
        // last-listed catch-all keeps winning overlaps exactly as before.
        let engine = PolicyEngine::test_stub();
        let store = cache::in_memory();
        seed_connect(
            &store,
            HOST,
            vec![
                header_rule("/v1/*", "specific"),
                header_rule("*", "catch-all"),
            ],
            vec![],
        )
        .await;

        let res = resolve_rules(
            &ctx(),
            HOST,
            &engine,
            &*store,
            connect::ServicePins::default(),
            Some("/v1/x"),
        )
        .await
        .unwrap();
        let ResolveResult::Resolved { rules, .. } = res else {
            panic!("expected Resolved");
        };
        let (auth, _) = applied_auth("/v1/x", &rules.injection_rules);
        assert_eq!(auth.as_deref(), Some("catch-all"));
        // A secret is not an app connection: nothing relabels its rows.
        assert!(rules.winning_connection_id.is_none());
        assert!(rules.winning_provider.is_none());
    }

    // ── host mismatch ─────────────────────────────────────────────────────

    use response::test_support::{body_json, TestBody};

    /// A connection row with real encrypted credentials bound to another host.
    async fn gated_app_conn(
        engine: &PolicyEngine,
        id: &str,
        provider: &str,
        creds: serde_json::Value,
    ) -> db::AppConnectionRow {
        let mut row = app_conn(id, provider);
        row.credentials = Some(
            engine
                .crypto
                .encrypt(
                    &creds.to_string(),
                    // The row's own owner, as resolution opens it.
                    &crypto::owners::APP_CONNECTION_CREDENTIALS.owner(&row.owner_org_id, id),
                )
                .await
                .expect("encrypt"),
        );
        row
    }

    /// The mismatch is SOFT at resolution: the request still resolves (no
    /// injection, exactly as before), and the choices ride on `ResolvedRules`
    /// for the failure paths to explain what happened.
    #[tokio::test]
    async fn host_mismatch_resolves_uncredentialed_and_records_the_choices() {
        let engine = PolicyEngine::test_stub();
        let store = cache::in_memory();
        let host = "your-domain.my.salesforce.com";
        let conn = gated_app_conn(
            &engine,
            "sf1",
            "salesforce",
            serde_json::json!({ "access_token": "t", "instance_host": "acme.my.salesforce.com" }),
        )
        .await;
        seed_connect(&store, host, vec![], vec![conn]).await;

        let res = resolve_rules(
            &ctx(),
            host,
            &engine,
            &*store,
            connect::ServicePins::default(),
            Some("/services/data/v60.0/sobjects/Opportunity"),
        )
        .await
        .unwrap();
        let ResolveResult::Resolved { rules, .. } = res else {
            panic!("expected Resolved");
        };
        assert!(!rules.injects(), "a mismatched host must inject nothing");
        let choices = rules.host_mismatch.as_deref().expect("mismatch recorded");
        assert_eq!(choices.len(), 1);
        assert_eq!(choices[0].id, "sf1");
        assert_eq!(choices[0].host.as_deref(), Some("acme.my.salesforce.com"));

        // And the transport-failure answer for these rules is the 421, not
        // the opaque 502 — the #1137 shape (placeholder host, DNS failure).
        let resp: hyper::Response<TestBody> = transport_failure_response(
            &rules,
            &ctx(),
            host,
            &failed_get("/services/data/v60.0/sobjects/Opportunity"),
            &anyhow::anyhow!("dns error"),
        );
        assert_eq!(resp.status(), hyper::StatusCode::MISDIRECTED_REQUEST);
    }

    fn failed_get(path: &str) -> FailedRequest {
        FailedRequest {
            method: hyper::Method::GET,
            path: path.to_string(),
            start: std::time::Instant::now(),
        }
    }

    /// Without a recorded mismatch, a local failure keeps the generic
    /// `resolution_failed`, and a request that never reached the upstream,
    /// sent or upgraded, says the host could not be reached: never "failed
    /// to resolve rules".
    #[tokio::test]
    async fn transport_failure_without_mismatch_names_what_failed() {
        let engine = PolicyEngine::test_stub();
        let store = cache::in_memory();
        seed_connect(&store, HOST, vec![], vec![]).await;
        let res = resolve_rules(
            &ctx(),
            HOST,
            &engine,
            &*store,
            connect::ServicePins::default(),
            Some("/x"),
        )
        .await
        .unwrap();
        let ResolveResult::Resolved { rules, .. } = res else {
            panic!("expected Resolved");
        };
        assert!(rules.host_mismatch.is_none());

        let local = anyhow::anyhow!("buffering request body");
        let resp: hyper::Response<TestBody> =
            transport_failure_response(&rules, &ctx(), HOST, &failed_get("/x"), &local);
        assert_eq!(resp.status(), hyper::StatusCode::BAD_GATEWAY);
        assert_eq!(body_json(resp).await["error"], "resolution_failed");

        // A real reqwest send failure: nothing listens on the discard port.
        let send_err = reqwest::Client::new()
            .get("http://127.0.0.1:9/")
            .send()
            .await
            .expect_err("nothing listens on :9");
        let wrapped = anyhow::Error::new(send_err).context("forwarding to http://127.0.0.1:9/");
        assert_eq!(undelivered(&wrapped), Some(false));
        let resp: hyper::Response<TestBody> =
            transport_failure_response(&rules, &ctx(), HOST, &failed_get("/x"), &wrapped);
        assert_eq!(resp.status(), hyper::StatusCode::BAD_GATEWAY);
        let json = body_json(resp).await;
        assert_eq!(json["error"], "upstream_unreachable");
        assert_eq!(json["host"], HOST);

        // A WebSocket upgrade that never reached its upstream is answered
        // the same, and is told when the upstream cut the handshake.
        for (closed_during_handshake, says) in
            [(false, "may not exist"), (true, "during the TLS handshake")]
        {
            let upgrade = anyhow::anyhow!("TLS handshake with upstream").context(
                crate::websocket::UpstreamUnreached {
                    closed_during_handshake,
                },
            );
            let resp: hyper::Response<TestBody> =
                transport_failure_response(&rules, &ctx(), HOST, &failed_get("/x"), &upgrade);
            assert_eq!(resp.status(), hyper::StatusCode::BAD_GATEWAY);
            let json = body_json(resp).await;
            assert_eq!(json["error"], "upstream_unreachable");
            assert!(json["message"].as_str().unwrap().contains(says), "{json}");
        }
    }

    fn alias_conn(id: &str, instance_host: Option<&str>) -> db::AppConnectionRow {
        db::AppConnectionRow {
            id: id.to_string(),
            provider: "salesforce".to_string(),
            scope: "workspace".to_string(),
            owner_org_id: "org_1".into(),
            credentials: None,
            label: Some("jane@acme.com".to_string()),
            metadata: instance_host.map(|h| serde_json::json!({ "bound_host": h })),
            access_limit: None,
            ..Default::default()
        }
    }

    async fn resolve_alias(
        host: &str,
        alias_connections: Vec<db::AppConnectionRow>,
    ) -> Box<ResolvedRules> {
        let engine = PolicyEngine::test_stub();
        let store = cache::in_memory();
        let resp = ConnectResponse {
            workspace_id: Some("p1".to_string()),
            organization_id: Some("o1".to_string()),
            alias_connections,
            ..Default::default()
        };
        crate::connect::seed_connect_cache(
            store.as_ref(),
            "o1",
            &crate::connect::connect_cache_key("o1", "p1", SESSION, host),
            TOKEN,
            &resp,
        )
        .await;
        let res = resolve_rules(
            &ctx(),
            host,
            &engine,
            &*store,
            connect::ServicePins::default(),
            Some("/services/oauth2/userinfo"),
        )
        .await
        .unwrap();
        let ResolveResult::Resolved { rules, .. } = res else {
            panic!("expected Resolved");
        };
        rules
    }

    /// An agent with a connected Salesforce org calls `login.salesforce.com`.
    /// Nothing may inject there, but the request must carry the bound host
    /// so the failure is answered with it.
    #[tokio::test]
    async fn alias_host_records_the_bound_host_without_injecting() {
        let rules = resolve_alias(
            "login.salesforce.com",
            vec![alias_conn("sf1", Some("acme.my.salesforce.com"))],
        )
        .await;
        assert!(!rules.injects(), "an alias host must never inject");
        let choices = rules.host_mismatch.as_deref().expect("mismatch recorded");
        assert_eq!(choices[0].id, "sf1");
        assert_eq!(choices[0].host.as_deref(), Some("acme.my.salesforce.com"));
    }

    /// A stored host outside the provider's zone is never vouched for.
    #[tokio::test]
    async fn alias_host_never_vouches_for_an_out_of_zone_bound_host() {
        let rules = resolve_alias(
            "login.salesforce.com",
            vec![alias_conn("sf1", Some("evil.test"))],
        )
        .await;
        let choices = rules.host_mismatch.as_deref().expect("mismatch recorded");
        assert_eq!(choices[0].host, None);
    }

    /// No connection of the owning provider → no mismatch; the failure path
    /// falls through to the native connect link.
    #[tokio::test]
    async fn alias_host_without_connections_records_nothing() {
        let rules = resolve_alias("login.salesforce.com", vec![]).await;
        assert!(rules.host_mismatch.is_none());
    }
}

//! HTTP gateway server: the listener entrypoint, connection handling, and the
//! control-plane router.
//!
//! This crate owns the [`Entrypoint`] abstraction, its first implementation
//! ([`GatewayServer`] — the combined proxy + control-plane listener), and the
//! request flow: accept → authenticate → resolve → MITM (the pipeline itself
//! lives in `proxy`).
//!
//! Axum handles normal HTTP routes (/healthz, the approvals API, the internal routes).
//! CONNECT requests are intercepted before reaching the router via a
//! `tower::service_fn` wrapper, following the official Axum http-proxy
//! example pattern.

pub mod address_form;
mod connection_api;
pub mod forwarded;
pub mod hop;
mod internal;
pub mod internal_port;
mod internal_sources;
mod kept_send;
mod port_setting;
pub mod proxy_protocol;
mod session_approvals;
pub mod tls_ended;

pub mod entrypoint;
pub use entrypoint::Entrypoint;

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::{Context, Result};
use axum::extract::State;
use axum::Router;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsConnector;
use tower::ServiceExt;
use tower_http::cors::CorsLayer;
use tracing::{debug, info, info_span, warn, Instrument};

use approval::{
    ApprovalDecision, ApprovalStore, DecisionOutcome, PendingApproval, APPROVAL_TIMEOUT_SECS,
};
use ca::CertificateAuthority;
use cache::CacheStore;
use context::auth::AuthUser;
use proxy::connect::PolicyEngineExt as _;
use proxy::connect::{self, AppConnectionResult, ConnectError, PolicyEngine};
use proxy::relay;

/// Pause before retrying a failed `accept`, so a persistent error (a truly
/// exhausted fd table) cannot spin the loop at full tilt.
const ACCEPT_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(100);

// `GatewayState` and `ProxyContext` live in `crate::context` (shared with the
// control-plane routes and feature code); re-exported so existing paths hold.
pub use context::{GatewayState, ProxyContext};

// ── GatewayServer ───────────────────────────────────────────────────────

/// The combined listener: absolute-form proxying, CONNECT interception, the
/// axum control-plane router, and the PostgreSQL front door, on one port.
/// The first byte a client sends tells them apart: HTTP starts with a
/// method's letter, a PostgreSQL client with a zero length byte or a TLS
/// handshake. Constructed by `main` and run through the [`Entrypoint`]
/// machinery.
pub struct GatewayServer {
    state: GatewayState,
    port: u16,
    postgres: dbproxy_postgres::FrontDoor,
    proxy_protocol: proxy_protocol::Mode,
    /// The TLS hop's certificates, when a public pair is set.
    hop: Option<Arc<hop::Configs>>,
    /// The forwarded port ([`forwarded`]), when set.
    forwarded_port: Option<u16>,
    /// The TLS-ended port ([`tls_ended`]), when set.
    tls_ended_port: Option<u16>,
    /// The internal port ([`internal_port`]), when set.
    internal_port: Option<u16>,
}

/// Build the HTTP client used for upstream requests.
///
/// - Redirects are disabled so 3xx responses are forwarded to the client as-is.
/// - `accept_invalid_certs` skips TLS certificate validation for upstream connections.
/// - DNS goes through the destination guard (`proxy::egress`): a name that
///   resolves only to non-public addresses fails with a refusal the forward
///   path turns into a 403, and hyper dials only the addresses it checked.
fn build_http_client(accept_invalid_certs: bool) -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .danger_accept_invalid_certs(accept_invalid_certs)
        .dns_resolver(proxy::egress::resolver())
        .build()
        .expect("build HTTP client")
}

/// Build the TLS config used to dial upstream WebSocket servers.
///
/// The sibling of [`build_http_client`], and built the same way for the same
/// reason: the WebSocket leg dials the same upstreams as the HTTP leg, so it
/// has to honor the same verification exemptions. Built once at startup rather
/// than per upgrade — a rustls config is expensive to assemble.
///
/// # Panics
///
/// Requires the process-default [`rustls::crypto::CryptoProvider`] that
/// [`ca::install_crypto_provider`] installs at startup: with both `ring` and
/// `aws_lc_rs` compiled in, rustls cannot choose one itself and
/// `ClientConfig::builder()` panics.
fn build_ws_tls_config(accept_invalid_certs: bool) -> Arc<rustls::ClientConfig> {
    let mut config = if accept_invalid_certs {
        rustls::ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(ca::AcceptAnyServerCert))
            .with_no_client_auth()
    } else {
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        rustls::ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth()
    };
    // The upstream leg speaks HTTP/1.1 — an upgrade cannot ride h2 here.
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Arc::new(config)
}

/// Parse `GATEWAY_SKIP_VERIFY_HOSTS` into a list of hostname patterns.
///
/// Patterns support:
/// - Exact match: `internal.corp`
/// - Wildcard subdomain prefix: `*.internal.corp`
///
/// Falls back to empty (no hosts skip verification) if the variable is unset.
fn parse_skip_verify_hosts() -> Vec<String> {
    std::env::var("GATEWAY_SKIP_VERIFY_HOSTS")
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Returns true if `host` matches any pattern in `patterns`.
///
/// - `*.example.com` matches `sub.example.com` but NOT `example.com` itself.
/// - `example.com` matches only `example.com`.
///
/// Patterns are pre-lowercased by `parse_skip_verify_hosts`.
fn host_matches_skip_verify(host: &str, patterns: &[String]) -> bool {
    let host = host.to_lowercase();
    patterns.iter().any(|pattern| {
        if let Some(suffix) = pattern.strip_prefix('*') {
            // "*.example.com" → suffix = ".example.com"
            host.ends_with(suffix) && host.len() > suffix.len()
        } else {
            host == *pattern
        }
    })
}

/// The stores a gateway keeps beside its database: the cache, the approval
/// store, and the flush signal between instances.
pub struct Stores {
    pub cache: Arc<dyn CacheStore>,
    pub approvals: Arc<dyn ApprovalStore>,
    pub flush_signal: Arc<dyn cache::flush::FlushSignal>,
}

impl GatewayServer {
    pub fn new(
        ca: CertificateAuthority,
        port: u16,
        policy_engine: Arc<PolicyEngine>,
        stores: Stores,
        parse_pool: dbproxy::parse_pool::ParsePool,
    ) -> Self {
        let Stores {
            cache,
            approvals: approval_store,
            flush_signal,
        } = stores;
        // One parse of the switch for the whole gateway (`common::tls_switch`).
        let global_skip = common::tls_switch::accept_invalid_certs_from_env();
        let skip_verify_hosts = Arc::new(parse_skip_verify_hosts());
        // Load the destination guard's allowlist now, so a malformed
        // GATEWAY_ALLOW_PRIVATE_DESTINATIONS is reported at boot rather than
        // on the first proxied request.
        let _ = proxy::egress::policy();

        if global_skip {
            warn!("GATEWAY_DANGER_ACCEPT_INVALID_CERTS is enabled: TLS verification disabled for ALL upstream hosts");
        } else if !skip_verify_hosts.is_empty() {
            warn!(hosts = ?skip_verify_hosts.as_ref(), "TLS verification disabled for matched hosts (GATEWAY_SKIP_VERIFY_HOSTS)");
        }
        if common::tls_switch::post_quantum_disabled_from_env() {
            warn!("GATEWAY_DISABLE_POST_QUANTUM_KEY_EXCHANGE is enabled: TLS with agents and upstream hosts uses classical key exchange only");
        }

        let state = GatewayState {
            ca: Arc::new(ca),
            http_client: build_http_client(global_skip),
            http_client_no_verify: build_http_client(true),
            skip_verify_hosts,
            ws_connector: TlsConnector::from(build_ws_tls_config(global_skip)),
            ws_connector_no_verify: TlsConnector::from(build_ws_tls_config(true)),
            policy_engine,
            cache,
            approval_store,
            flush_signal,
        };

        let postgres = dbproxy_postgres::FrontDoor {
            ca: Arc::clone(&state.ca),
            policy_engine: Arc::clone(&state.policy_engine),
            cache: Arc::clone(&state.cache),
            approvals: Arc::clone(&state.approval_store),
            parse_pool,
            slots: dbproxy::limits::SessionSlots::default(),
            cancels: dbproxy_postgres::cancel::CancelKeys::default(),
            public: None,
        };

        Self {
            state,
            port,
            postgres,
            proxy_protocol: proxy_protocol::Mode::Off,
            hop: None,
            forwarded_port: None,
            tls_ended_port: None,
            internal_port: None,
        }
    }

    /// Read a PROXY protocol v2 header in front of every connection
    /// ([`proxy_protocol`]). Off unless set.
    #[must_use]
    pub fn with_proxy_protocol(mut self, mode: proxy_protocol::Mode) -> Self {
        self.proxy_protocol = mode;
        self
    }

    /// Serve TLS on this port with the gateway's public pair ([`hop`]).
    /// Off unless set: a TLS handshake is then a database client's, as it
    /// always was.
    #[must_use]
    pub fn with_public_cert(mut self, public: Arc<ca::public::PublicCert>) -> Self {
        self.postgres.public = Some(dbproxy_postgres::client::PublicPostgres::new(Arc::clone(
            &public,
        )));
        self.hop = Some(Arc::new(hop::Configs::new(public)));
        self
    }

    /// Also listen on `port` for an HTTP load balancer, trusting its
    /// forwarded headers there only ([`forwarded`]). Off unless set.
    #[must_use]
    pub fn with_forwarded_port(mut self, port: u16) -> Self {
        self.forwarded_port = Some(port);
        self
    }

    /// Also listen on `port` for connections a load balancer already
    /// decrypted ([`tls_ended`]). The main port then refuses an agent
    /// credential in plain. Off unless set.
    #[must_use]
    pub fn with_tls_ended_port(mut self, port: u16) -> Self {
        self.tls_ended_port = Some(port);
        self
    }

    /// Also listen on `port` for the API's own calls inside a private
    /// network ([`internal_port`]): no PROXY header, no forwarded trust,
    /// the gateway's own routes only. Off unless set.
    #[must_use]
    pub fn with_internal_port(mut self, port: u16) -> Self {
        self.internal_port = Some(port);
        self
    }

    /// Whether a session token sent in plain is refused: when TLS is
    /// there to use, on this port (a public pair) or in front of another
    /// (the TLS-ended port).
    fn refuses_session_token_on_plain(&self) -> bool {
        self.hop.is_some() || self.tls_ended_port.is_some()
    }

    /// Start the gateway TCP listener. Runs forever.
    ///
    /// This listener takes proxy requests in plain, the proxy credential
    /// included. It is the self-host default for `oc_agent_` credentials
    /// when the gateway holds no TLS pair.
    pub async fn run(&self) -> Result<()> {
        let addr = SocketAddr::from(([0, 0, 0, 0], self.port));
        let listener = TcpListener::bind(addr)
            .await
            .context("binding TCP listener")?;

        // Report what we actually bound rather than what we asked for: with
        // `--port 0` the OS assigns the port, and the requested address would
        // report `:0` — leaving no way to discover where the gateway is listening.
        let bound_addr = listener.local_addr().context("reading bound address")?;
        // Bound before the main port reports: a gateway that says it is
        // listening has both ports.
        let forwarded_listener = match self.forwarded_port {
            Some(port) => {
                let addr = SocketAddr::from(([0, 0, 0, 0], port));
                let l = TcpListener::bind(addr)
                    .await
                    .context("binding the forwarded port")?;
                let bound = l.local_addr().context("reading the forwarded address")?;
                info!(addr = %bound, "forwarded port: X-Forwarded-For and X-Forwarded-Proto are trusted here; reachable from the load balancer only");
                Some(l)
            }
            None => None,
        };
        let tls_ended_listener = match self.tls_ended_port {
            Some(port) => {
                let addr = SocketAddr::from(([0, 0, 0, 0], port));
                let l = TcpListener::bind(addr)
                    .await
                    .context("binding the TLS-ended port")?;
                let bound = l.local_addr().context("reading the TLS-ended address")?;
                info!(addr = %bound, "TLS-ended port: connections here were decrypted by the load balancer; session tokens are taken here, not in plain on the main port");
                Some(l)
            }
            None => None,
        };
        let internal_listener = match self.internal_port {
            Some(port) => {
                let addr = SocketAddr::from(([0, 0, 0, 0], port));
                let l = TcpListener::bind(addr)
                    .await
                    .context("binding the internal port")?;
                let bound = l.local_addr().context("reading the internal address")?;
                info!(addr = %bound, "internal port: the gateway's own routes only, no PROXY header, no forwarded trust; reachable from the API only");
                Some(l)
            }
            None => None,
        };

        if self.proxy_protocol == proxy_protocol::Mode::Required {
            info!("every connection must open with a PROXY protocol v2 header");
        }
        info!(addr = %bound_addr, "listening for connections");

        // CORS configuration for browser → gateway requests.
        // credentials: true requires explicit headers/methods (not wildcard *).
        // The allowed origins are the ones the API trusts, never the request's
        // own: with credentials on, an echoed origin lets any page that rides
        // the session cookie read these routes (`context::origins`). Any other
        // origin gets no `Access-Control-Allow-Origin` header; the request
        // itself is still served, so a caller that is not a browser (the CLI,
        // the SDKs) is unaffected.
        let allowed_origins = context::origins::resolved()
            .allowed
            .iter()
            .filter_map(|origin| hyper::header::HeaderValue::from_str(origin).ok());
        let cors_layer = CorsLayer::new()
            .allow_origin(tower_http::cors::AllowOrigin::list(allowed_origins))
            .allow_headers([
                hyper::header::CONTENT_TYPE,
                hyper::header::AUTHORIZATION,
                hyper::header::ACCEPT,
                // Cloud scopes browser → gateway vault calls to the active
                // workspace via this header; it must be allow-listed or the CORS
                // preflight blocks the request. (OSS never sends it.)
                hyper::header::HeaderName::from_static("x-workspace-id"),
                hyper::header::HeaderName::from_static("x-organization-id"),
                // Rename compat (temporary): old browser callers still send
                // the pre-rename header.
                common::compat::LEGACY_WORKSPACE_HEADER,
            ])
            .allow_methods([
                Method::GET,
                Method::POST,
                Method::PUT,
                Method::DELETE,
                Method::OPTIONS,
            ])
            .allow_credentials(true);

        // Build the Axum router for non-CONNECT routes.
        // The fallback returns 400 Bad Request for anything other than defined routes.
        let axum_router = Router::new()
            .route("/healthz", axum::routing::get(healthz))
            .route("/me", axum::routing::get(me))
            // /v1 routes
            .route(
                "/v1/connections/{connectionId}/test",
                axum::routing::post(connection_api::test_connection),
            )
            .route(
                "/v1/cache/invalidate",
                axum::routing::post(invalidate_cache),
            )
            .route(
                "/v1/approvals/pending",
                axum::routing::get(get_pending_approvals),
            )
            .route(
                "/v1/approvals/{id}/decision",
                axum::routing::post(submit_approval_decision),
            )
            // /api legacy routes (backwards compatibility)
            .route(
                "/api/cache/invalidate",
                axum::routing::post(invalidate_cache),
            )
            .route(
                "/api/approvals/pending",
                axum::routing::get(get_pending_approvals),
            )
            .route(
                "/api/approvals/{id}/decision",
                axum::routing::post(submit_approval_decision),
            );

        // Routes the build adds (`context::hooks::install_extra_routes`).
        let axum_router = context::hooks::mount_extra_routes(axum_router)
            .layer(cors_layer)
            // After the CORS layer, so outside it: the API's own door. A
            // browser is given no leave to send the secret header here.
            .route(
                "/internal/cache/invalidate",
                axum::routing::post(internal::invalidate_cache),
            )
            .route("/internal/check", axum::routing::post(internal::check))
            .route(
                "/internal/llm-rests",
                axum::routing::get(internal::llm_rests),
            )
            .route(
                "/internal/llm-rests/{key_id}",
                axum::routing::delete(internal::wake_llm_key),
            )
            .merge(internal_sources::routes())
            .route(
                "/internal/approvals/pending",
                axum::routing::get(internal::pending_approvals),
            )
            .route(
                "/internal/approvals/{id}/decision",
                axum::routing::post(internal::decide_approval),
            )
            .merge(session_approvals::routes())
            .fallback(fallback)
            .with_state(self.state.clone());

        if let Some(l) = forwarded_listener {
            tokio::spawn(serve_forwarded(
                l,
                self.state.clone(),
                axum_router.clone(),
                self.refuses_session_token_on_plain(),
            ));
        }
        if let Some(l) = tls_ended_listener {
            tokio::spawn(serve_tls_ended(
                l,
                self.proxy_protocol,
                self.state.clone(),
                axum_router.clone(),
            ));
        }
        if let Some(l) = internal_listener {
            tokio::spawn(serve_internal(l, self.state.clone(), axum_router.clone()));
        }
        // Kept calls nobody answered in time are ended from here.
        tokio::spawn(kept_send::sweep(self.state.clone()));

        let mut shutdown_signal = shutdown::subscribe();

        loop {
            let (stream, peer_addr) = tokio::select! {
                accepted = listener.accept() => match accepted {
                    Ok(conn) => conn,
                    Err(e) => {
                        // Accept failures are almost always transient and
                        // self-healing (EMFILE clears as connections close,
                        // ECONNABORTED is a client that gave up mid-handshake).
                        // Propagating one would tear down every healthy
                        // connection this proxy is carrying.
                        warn!(error = %e, "accept failed; retrying");
                        tokio::time::sleep(ACCEPT_RETRY_DELAY).await;
                        continue;
                    }
                },
                _ = shutdown_signal.wait() => break,
            };

            let state = self.state.clone();
            let router = axum_router.clone();
            let postgres = self.postgres.clone();
            let guard = shutdown::task_guard();
            let mode = self.proxy_protocol;
            let hop = self.hop.clone();
            // With TLS there to use (a public pair here, or a load balancer
            // that ends it in front of the TLS-ended port), the plain port
            // takes no new session's token: its proxy URL is https://.
            let refuse_session_token_on_plain = self.refuses_session_token_on_plain();

            tokio::spawn(async move {
                let _guard = guard;
                let mut stream = stream;
                // The client's address: the socket's peer, or what the load
                // balancer's header says it is. Read before the first byte
                // is sorted, so every protocol on this port gets it.
                let peer_addr = match client_addr(&mut stream, peer_addr, mode).await {
                    Ok(addr) => addr,
                    Err(e) => {
                        // Closed with no answer: nothing on this connection
                        // can be trusted to say who it is.
                        debug!(peer = %peer_addr, error = %e, "connection closed: no valid PROXY protocol header");
                        return;
                    }
                };
                let first = first_byte(&stream).await;
                if let (Some(dbproxy_postgres::TLS_HANDSHAKE), Some(hop)) = (first, hop.as_deref())
                {
                    serve_tls(stream, peer_addr, hop, postgres, state, router).await;
                    return;
                }
                match first {
                    Some(byte) if is_postgres_opening(byte) => {
                        postgres.serve(stream, peer_addr).await
                    }
                    Some(_) => {
                        let hop = Hop::Plain {
                            session_token_refused: refuse_session_token_on_plain,
                        };
                        if let Err(e) = handle_plain_connection(
                            stream,
                            peer_addr,
                            hop,
                            forwarded::Listener::Main,
                            state,
                            router,
                        )
                        .await
                        {
                            warn!(peer = %peer_addr, error = ?e, "connection error");
                        }
                    }
                    None => debug!(peer = %peer_addr, "connection closed before speaking"),
                }
            });
        }

        // Closing the port is what stops new work: anything that connects from
        // here on is refused rather than accepted into a process on its way
        // out. Dropped explicitly rather than at the end of the scope so the
        // port is provably shut before the line below claims it is.
        drop(listener);
        info!("listener closed — draining connections");
        Ok(())
    }
}

/// The combined HTTP proxy + control-plane listener as an [`Entrypoint`] —
/// the gateway's first (and so far only) front door.
#[async_trait::async_trait]
impl Entrypoint for GatewayServer {
    fn name(&self) -> &'static str {
        "http"
    }

    async fn run(self: Box<Self>) -> Result<()> {
        GatewayServer::run(&self).await
    }
}

// ── Axum route handlers ─────────────────────────────────────────────────

async fn healthz() -> axum::Json<serde_json::Value> {
    axum::Json(serde_json::json!({
        "status": "ok",
        "version": common::version::app_version(),
    }))
}

/// Protected: returns the authenticated user's ID.
async fn me(auth: AuthUser) -> String {
    auth.user_id
}

/// Invalidate all cached CONNECT responses for the authenticated workspace.
/// Called by the web app after secret/rule mutations so agents pick up
/// changes immediately instead of waiting for the 60-second TTL.
async fn invalidate_cache(
    auth: AuthUser,
    State(state): State<GatewayState>,
) -> impl axum::response::IntoResponse {
    let span = info_span!("cache_invalidate",
        workspace_id = %auth.workspace_id,
        user_id = %auth.user_id,
        auth_method = %auth.auth_method,
    );
    async move {
        flush_workspace_cache(&state, &auth.workspace_id).await;
        info!("cache invalidated");
        (
            StatusCode::OK,
            axum::Json(serde_json::json!({ "invalidated": true })),
        )
    }
    .instrument(span)
    .await
}

/// Drop every cached CONNECT resolution (and app injection) for a workspace.
///
/// The cached responses carry resolved credentials (sealed), so anything that
/// revokes or replaces a credential must flush them, or a stale value keeps
/// injecting for up to the cache TTL. The cache is the shared Redis store
/// when one is configured, so the flush reaches every gateway instance.
pub(crate) async fn flush_workspace_cache(state: &GatewayState, workspace_id: &str) {
    let org_id = match db::find_organization_id_by_workspace(
        &state.policy_engine.pool,
        workspace_id,
    )
    .await
    {
        Ok(Some(oid)) => oid,
        other => {
            warn!(
                error = ?other.err(),
                "cache invalidation: failed to resolve org_id; using broad prefix"
            );
            String::new()
        }
    };
    flush_scoped_cache(state, &org_id, workspace_id).await;
}

/// The flush itself, for a workspace whose organization is already known.
pub(crate) async fn flush_scoped_cache(state: &GatewayState, org_id: &str, workspace_id: &str) {
    state
        .cache
        .del_by_prefix(&proxy::connect::injection_cache_prefix(
            org_id,
            workspace_id,
        ))
        .await;
    // This version's entries and the ones an older gateway reads during a
    // rolling deploy.
    proxy::connect::drop_connect_cache(&*state.cache, org_id, workspace_id).await;
    // The opened rules this process holds for the workspace, then the signal
    // that drops them in every other process. Without a signal (one gateway)
    // the local drop is the whole flush.
    proxy::connect::sealed::plain_cache().drop_workspace(workspace_id);
    // A session that ran out and was just given more time works at once.
    proxy::connect::forget_stopped_sessions_of(workspace_id);
    // And what the vault's sessions keep open is read again now.
    proxy::connect::vault_flushed(workspace_id);
    state.flush_signal.publish(org_id, workspace_id).await;
}

// `PendingParams` lives in `crate::approval` (wire shapes shared with the
// org poll in `org_routes`); re-exported so existing paths hold.
use approval::PendingParams;

/// Long-poll for pending manual approval requests.
/// Returns immediately if new (non-excluded) approvals exist, otherwise waits up to 30s.
async fn get_pending_approvals(
    auth: AuthUser,
    State(state): State<GatewayState>,
    axum::extract::Query(params): axum::extract::Query<PendingParams>,
) -> impl axum::response::IntoResponse {
    let span = info_span!("approval_poll",
        workspace_id = %auth.workspace_id,
        user_id = %auth.user_id,
        auth_method = %auth.auth_method,
    );
    async move {
        let org_id =
            db::find_organization_id_by_workspace(&state.policy_engine.pool, &auth.workspace_id)
                .await
                .ok()
                .flatten()
                .unwrap_or_default();

        let exclude: std::collections::HashSet<&str> = params
            .exclude
            .split(',')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();

        info!(exclude_count = exclude.len(), "approval poll started");

        let store = &state.approval_store;
        let (org, workspace, exclude) = (org_id.as_str(), auth.workspace_id.as_str(), &exclude);
        let list = move || async move {
            let mut pending = store.list_pending(org, workspace).await;
            pending.retain(|a| !exclude.contains(a.id.as_str()));
            pending
        };

        let mut pending = list().await;

        let mut long_polled = false;
        if pending.is_empty() && params.long_poll() {
            // Subscribe BEFORE the list that decides to wait: an approval
            // stored between an empty list and a later subscribe notifies
            // nobody and would hold this poll for its whole window. Listing
            // again after subscribing catches one stored before the
            // subscription; the subscription catches one stored after it.
            let new_approval = store.subscribe_new(org, workspace).await;
            pending = list().await;
            if pending.is_empty() {
                long_polled = true;
                let mut shutdown_signal = shutdown::subscribe();
                // A poller holding a connection open for 30 seconds would pin the
                // drain for its whole window. Answer "nothing pending" at once and
                // let the SDK re-poll against the replacement instance.
                let got_new = tokio::select! {
                    got_new = new_approval.wait(std::time::Duration::from_secs(30)) => got_new,
                    _ = shutdown_signal.wait() => false,
                };
                if got_new {
                    // Parallel requests land a beat apart. Answer with the whole
                    // burst, not its first request, so every surface sees one
                    // task at once instead of a card that grows after it shows.
                    tokio::time::sleep(approval::BURST_COALESCE).await;
                    pending = list().await;
                }
            }
        }

        info!(
            count = pending.len(),
            long_polled, "approval poll completed"
        );

        pending_answer(&pending)
    }
    .instrument(span)
    .await
}

/// The body every list of held approvals answers with, whichever door asked.
pub(crate) fn pending_answer(pending: &[PendingApproval]) -> axum::Json<serde_json::Value> {
    axum::Json(serde_json::json!({
        "requests": pending.iter().map(pending_approval_row).collect::<Vec<_>>(),
        "timeoutSeconds": APPROVAL_TIMEOUT_SECS,
    }))
}

use approval::pending_approval_row;

/// Why a decision could not be matched to a held approval — or that it was.
///
/// The two rejection arms answer the same 404 on the wire (naming a foreign
/// workspace's approval would be an existence oracle) but must never share a
/// log line: `NotFound` is the everyday shape (the approval expired, was
/// already decided, or a client re-submitted after settlement — #1074), while
/// `WrongWorkspace` is a tenant-fencing signal worth alerting on.
#[derive(Debug, PartialEq, Eq)]
enum DecisionLookup<'a> {
    /// A live approval in the caller's workspace.
    Pending,
    /// No live approval under this id for the caller's workspace.
    NotFound,
    /// A live approval exists but is scoped to another workspace.
    WrongWorkspace { stored_workspace_id: &'a str },
}

/// Classify what `get_pending` returned against the authenticated workspace.
/// Pure, so the three arms are unit-testable without a store.
///
/// `WrongWorkspace` is live on the in-memory store, which looks an approval up
/// by id alone; the Redis store's key already carries the workspace, so a
/// foreign id misses there and lands as `NotFound`. Keeping the check in the
/// handler makes the fence independent of which backend is wired in.
fn classify_decision_lookup<'a>(
    found: Option<&'a PendingApproval>,
    auth_workspace_id: &str,
) -> DecisionLookup<'a> {
    match found {
        None => DecisionLookup::NotFound,
        Some(a) if a.workspace_id == auth_workspace_id => DecisionLookup::Pending,
        Some(a) => DecisionLookup::WrongWorkspace {
            stored_workspace_id: &a.workspace_id,
        },
    }
}

/// The organization a decision's lookup is keyed by. A workspace with none
/// gives an empty id, so the lookup misses and the answer is 404. A database
/// that could not answer is 503: the caller should retry, not read the
/// approval as gone.
fn decision_organization(
    lookup: anyhow::Result<Option<String>>,
) -> Result<String, (StatusCode, axum::Json<serde_json::Value>)> {
    match lookup {
        Ok(org_id) => Ok(org_id.unwrap_or_default()),
        Err(_) => Err(decision_unavailable()),
    }
}

/// The wire answer for a decision that could not be taken now and may be
/// sent again: the approval is still there.
fn decision_unavailable() -> (StatusCode, axum::Json<serde_json::Value>) {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        axum::Json(serde_json::json!({ "error": "unavailable" })),
    )
}

/// The wire answer for an approval of the whole command of a call that
/// belongs to none: nothing was decided, and the call still waits to be
/// approved by itself.
fn no_command() -> (StatusCode, axum::Json<serde_json::Value>) {
    (
        StatusCode::CONFLICT,
        axum::Json(serde_json::json!({ "error": "no_command" })),
    )
}

/// The wire answer for an approval of a call that is not kept
/// (`proxy::kept::keep_for_command`): nothing was decided, and the call
/// still waits for its command to be approved, or to be denied.
fn command_only() -> (StatusCode, axum::Json<serde_json::Value>) {
    (
        StatusCode::CONFLICT,
        axum::Json(serde_json::json!({ "error": "command_only" })),
    )
}

/// The wire answer for a decision that was taken.
fn decision_taken() -> (StatusCode, axum::Json<serde_json::Value>) {
    (
        StatusCode::OK,
        axum::Json(serde_json::json!({ "success": true })),
    )
}

/// The wire answer for both rejection arms: identical on purpose, so a caller
/// cannot tell "never existed" from "exists in another workspace".
fn approval_not_found() -> (StatusCode, axum::Json<serde_json::Value>) {
    (
        StatusCode::NOT_FOUND,
        axum::Json(serde_json::json!({ "error": "approval_not_found" })),
    )
}

/// 410 Gone: the request was found a moment ago and no longer waits. It was
/// answered, it is being sent, its time ran out, or its connection is gone.
fn approval_expired() -> (StatusCode, axum::Json<serde_json::Value>) {
    (
        StatusCode::GONE,
        axum::Json(serde_json::json!({ "error": "approval_expired" })),
    )
}

/// Submit a decision for a pending manual approval request.
///
/// Every log line here carries `approval_id` (and `decision` once parsed) as
/// an EVENT field, not only on the enclosing span: the span is opened at INFO,
/// and a WARN-only deployment filter drops span fields with it. #1074 was
/// investigated from exactly such identifier-less WARNs.
async fn submit_approval_decision(
    auth: AuthUser,
    State(state): State<GatewayState>,
    axum::extract::Path(approval_id): axum::extract::Path<String>,
    axum::Json(body): axum::Json<DecisionBody>,
) -> impl axum::response::IntoResponse {
    let span = info_span!("approval_decision",
        workspace_id = %auth.workspace_id,
        user_id = %auth.user_id,
        auth_method = %auth.auth_method,
        approval_id = %approval_id,
    );
    deliver_decision(
        &state,
        &auth.workspace_id,
        auth.user_id,
        &approval_id,
        body.decision,
    )
    .instrument(span)
    .await
}

/// Decide one held approval of `workspace_id` in the name of `user_id`.
///
/// The caller has already established that this person may act on this
/// workspace now. Both doors end here, so a decision is matched, delivered
/// and attributed the same way whichever one it came through.
pub(crate) async fn deliver_decision(
    state: &GatewayState,
    workspace_id: &str,
    user_id: String,
    approval_id: &str,
    decision: ApprovalDecision,
) -> (StatusCode, axum::Json<serde_json::Value>) {
    let decision_str = match decision {
        ApprovalDecision::Approve => "approve",
        ApprovalDecision::Deny => "deny",
        ApprovalDecision::ApproveCommand => "approve_command",
    };
    // The org id is part of the Redis key. A lookup that fails is 503, never
    // the "not found" an empty org id would give.
    let lookup =
        db::find_organization_id_by_workspace(&state.policy_engine.pool, workspace_id).await;
    if let Err(e) = &lookup {
        warn!(
            approval_id = %approval_id,
            decision = decision_str,
            error = ?e,
            "approval decision: failed to resolve organization"
        );
    }
    let org_id = match decision_organization(lookup) {
        Ok(org_id) => org_id,
        Err(answer) => return answer,
    };
    if org_id.is_empty() {
        warn!(
            approval_id = %approval_id,
            decision = decision_str,
            "approval decision: workspace has no organization; lookup will miss"
        );
    }

    // O(1) lookup: verify the approval exists and belongs to this workspace.
    let found = state
        .approval_store
        .get_pending(&org_id, workspace_id, approval_id)
        .await;
    match classify_decision_lookup(found.as_ref(), workspace_id) {
        DecisionLookup::Pending => {}
        DecisionLookup::NotFound => {
            // The common shape: expired, already decided, or a client
            // re-submitting a decision that has already been honoured.
            // Correlate on `approval_id` against "holding request for
            // approval" / "approval decision submitted" before reading
            // this as a lost decision.
            warn!(
                approval_id = %approval_id,
                decision = decision_str,
                "approval decision rejected: no pending approval (expired, already decided, or unknown)"
            );
            return approval_not_found();
        }
        DecisionLookup::WrongWorkspace {
            stored_workspace_id,
        } => {
            // Tenant fence. The wire answer is deliberately the same 404:
            // the log is where this branch is told apart.
            warn!(
                approval_id = %approval_id,
                decision = decision_str,
                stored_workspace_id = %stored_workspace_id,
                "approval decision rejected: approval belongs to another workspace"
            );
            return approval_not_found();
        }
    }

    // The lookup above said it is there.
    let Some(card) = found else {
        return approval_not_found();
    };

    info!(
        approval_id = %approval_id,
        decision = decision_str,
        "approval decision submitted"
    );
    // The person's part ends here: what is left is the gateway's own work.
    let waited =
        std::time::Duration::from_secs(approval::unix_now().saturating_sub(card.created_at));
    let decider = user_id.clone();
    let taken = || {
        telemetry::observer::observer().decision(telemetry::observer::Decision {
            user_id: &decider,
            workspace_id,
            app: card.app.as_deref(),
            host: &card.host,
            approved: !matches!(decision, ApprovalDecision::Deny),
            waited,
        });
        decision_taken()
    };
    let choice = match decision {
        // Nothing of this call is stored, so approving it would send
        // nothing: its command is what a person approves.
        ApprovalDecision::Approve if proxy::kept::command_only(&card) => {
            warn!(
                approval_id = %approval_id,
                decision = decision_str,
                "approval decision rejected: the call is not kept, only its command can be approved"
            );
            return command_only();
        }
        ApprovalDecision::Approve => kept_send::Choice::Approve,
        ApprovalDecision::Deny => kept_send::Choice::Deny,
        // A command is approved for one run of it, not for this one card
        // (`proxy::command::approve`).
        ApprovalDecision::ApproveCommand => {
            let approved = proxy::command::approve(&*state.approval_store, &card, &user_id).await;
            return match approved {
                proxy::command::Approved::Stored => taken(),
                proxy::command::Approved::TooLate => {
                    warn!(
                        approval_id = %approval_id,
                        decision = decision_str,
                        "approval decision submitted but approval already expired"
                    );
                    approval_expired()
                }
                proxy::command::Approved::NoCommand => {
                    warn!(
                        approval_id = %approval_id,
                        decision = decision_str,
                        "approval decision rejected: the call belongs to no command"
                    );
                    no_command()
                }
                proxy::command::Approved::Unavailable => {
                    warn!(
                        approval_id = %approval_id,
                        decision = decision_str,
                        "approval decision could not be taken; the call still waits"
                    );
                    decision_unavailable()
                }
            };
        }
    };
    let delivered = if card.kept.is_some() {
        // No connection waits on a kept call: the decision takes the call
        // itself, and an approval sends it from here.
        match kept_send::decide(state, &org_id, workspace_id, approval_id, choice, user_id).await {
            kept_send::Decided::Taken => true,
            kept_send::Decided::TooLate => false,
            kept_send::Decided::Unavailable => {
                warn!(
                    approval_id = %approval_id,
                    decision = decision_str,
                    "approval decision could not be taken; the call still waits"
                );
                return decision_unavailable();
            }
        }
    } else {
        state
            .approval_store
            .submit_outcome(
                &org_id,
                workspace_id,
                approval_id,
                DecisionOutcome {
                    decision,
                    approved_by: Some(user_id),
                },
            )
            .await
    };

    if delivered {
        taken()
    } else {
        // Found a moment ago, gone now: the held request was released
        // between the lookup and the delivery (timeout, or another
        // decider won the race), or the kept call is in somebody else's
        // hands (it is being sent, or it is ending).
        warn!(
            approval_id = %approval_id,
            decision = decision_str,
            "approval decision submitted but approval already expired"
        );
        approval_expired()
    }
}

/// Request body for the approval decision endpoint.
/// Deserializes directly into the enum — Axum returns 422 on invalid values.
#[derive(serde::Deserialize)]
struct DecisionBody {
    decision: ApprovalDecision,
}

/// Reject non-proxy, non-CONNECT requests to unknown routes with 400 Bad Request.
async fn fallback() -> StatusCode {
    StatusCode::BAD_REQUEST
}

/// An HTTP proxy request has an absolute URI with `http://` or `https://`
/// scheme (RFC 7230 §5.3.2). Direct requests use origin-form (`/path`).
/// Also matches `https://` because some clients (axios v1.x) send absolute-form
/// HTTPS URIs to the proxy port instead of using CONNECT.
fn is_http_proxy_request<T>(req: &Request<T>) -> bool {
    matches!(req.uri().scheme_str(), Some("http" | "https"))
}

// ── Connection handling ─────────────────────────────────────────────────

/// A TLS handshake on the shared port with a public pair set: read the
/// ClientHello, sort it ([`hop::sort_hello`]), finish the handshake with the
/// certificate its lane takes, and serve what is inside.
async fn serve_tls(
    stream: TcpStream,
    peer_addr: SocketAddr,
    hop: &hop::Configs,
    postgres: dbproxy_postgres::FrontDoor,
    state: GatewayState,
    router: Router,
) {
    let acceptor =
        tokio_rustls::LazyConfigAcceptor::new(rustls::server::Acceptor::default(), stream);
    let start = match tokio::time::timeout(hop::CLIENT_HELLO_TIMEOUT, acceptor).await {
        Ok(Ok(start)) => start,
        Ok(Err(e)) => {
            debug!(peer = %peer_addr, error = %e, "TLS: no readable ClientHello");
            return;
        }
        Err(_) => {
            debug!(peer = %peer_addr, "TLS: ClientHello took too long");
            return;
        }
    };
    let lane = hop::sort_hello(&start.client_hello(), |name| hop.public.covers(name));
    let config = match lane {
        hop::Lane::Proxy => Arc::clone(&hop.proxy),
        hop::Lane::PostgresPublic => Arc::clone(&hop.postgres_public),
        hop::Lane::PostgresOwn => match dbproxy_postgres::client::own_server_config(&state.ca) {
            Ok(config) => config,
            Err(e) => {
                warn!(peer = %peer_addr, error = %e, "TLS: no database certificate");
                return;
            }
        },
    };
    match lane {
        hop::Lane::Proxy => {
            let activity = Arc::default();
            let start = tokio_rustls::StartHandshake::from_parts(
                start.accepted,
                relay::Watched::new(start.io, Arc::clone(&activity)),
            );
            let Some(tls) = finish_handshake(start, config, peer_addr).await else {
                return;
            };
            if let Err(e) = handle_connection(
                tls,
                activity,
                peer_addr,
                Hop::Tls,
                forwarded::Listener::Main,
                state,
                router,
            )
            .await
            {
                warn!(peer = %peer_addr, error = ?e, "connection error");
            }
        }
        hop::Lane::PostgresPublic | hop::Lane::PostgresOwn => {
            if let Some(tls) = finish_handshake(start, config, peer_addr).await {
                postgres.serve_tls(tls, peer_addr).await;
            }
        }
    }
}

/// The rest of a TLS handshake whose ClientHello was read. `None` when it
/// failed or took too long, which is logged here.
async fn finish_handshake<IO>(
    start: tokio_rustls::StartHandshake<IO>,
    config: Arc<rustls::ServerConfig>,
    peer_addr: SocketAddr,
) -> Option<tokio_rustls::server::TlsStream<IO>>
where
    IO: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    match tokio::time::timeout(hop::CLIENT_HELLO_TIMEOUT, start.into_stream(config)).await {
        Ok(Ok(tls)) => Some(tls),
        Ok(Err(e)) => {
            debug!(peer = %peer_addr, error = %e, "TLS handshake failed");
            None
        }
        Err(_) => {
            debug!(peer = %peer_addr, "TLS handshake took too long");
            None
        }
    }
}

/// [`handle_connection`] for a connection that arrives without TLS of ours:
/// its socket is watched as it is.
async fn handle_plain_connection(
    stream: TcpStream,
    peer_addr: SocketAddr,
    hop: Hop,
    listener: forwarded::Listener,
    state: GatewayState,
    router: Router,
) -> Result<()> {
    let activity = Arc::default();
    let stream = relay::Watched::new(stream, Arc::clone(&activity));
    handle_connection(stream, activity, peer_addr, hop, listener, state, router).await
}

/// Accept connections until shutdown, serving each on its own task under a
/// drain guard. `name` labels the listener in log lines.
async fn accept_loop<F, Fut>(listener: TcpListener, name: &'static str, serve: F)
where
    F: Fn(TcpStream, SocketAddr) -> Fut,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let mut shutdown_signal = shutdown::subscribe();
    loop {
        let (stream, peer_addr) = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(conn) => conn,
                Err(e) => {
                    warn!(error = %e, "{name}: accept failed; retrying");
                    tokio::time::sleep(ACCEPT_RETRY_DELAY).await;
                    continue;
                }
            },
            _ = shutdown_signal.wait() => break,
        };
        let guard = shutdown::task_guard();
        let served = serve(stream, peer_addr);
        tokio::spawn(async move {
            let _guard = guard;
            served.await;
        });
    }
}

/// The forwarded port's accept loop: plain HTTP from the load balancer, no
/// PROXY header, no TLS and no PostgreSQL. Stops with the main listener.
async fn serve_forwarded(
    listener: TcpListener,
    state: GatewayState,
    router: Router,
    session_token_refused: bool,
) {
    accept_loop(listener, "forwarded port", |stream, peer_addr| {
        let (state, router) = (state.clone(), router.clone());
        async move {
            let hop = Hop::Plain {
                session_token_refused,
            };
            let listener = forwarded::Listener::Forwarded;
            if let Err(e) =
                handle_plain_connection(stream, peer_addr, hop, listener, state, router).await
            {
                warn!(peer = %peer_addr, error = ?e, "forwarded port: connection error");
            }
        }
    })
    .await;
}

/// The internal port's accept loop ([`internal_port`]): plain HTTP from the
/// API, no PROXY header, no TLS and no PostgreSQL. A proxy request and the
/// address form are refused, and a session token is never taken.
async fn serve_internal(listener: TcpListener, state: GatewayState, router: Router) {
    accept_loop(listener, "internal port", |stream, peer_addr| {
        let (state, router) = (state.clone(), router.clone());
        async move {
            let hop = Hop::Plain {
                session_token_refused: true,
            };
            let listener = forwarded::Listener::Internal;
            if let Err(e) =
                handle_plain_connection(stream, peer_addr, hop, listener, state, router).await
            {
                warn!(peer = %peer_addr, error = ?e, "internal port: connection error");
            }
        }
    })
    .await;
}

/// The TLS-ended port's accept loop ([`tls_ended`]): the load balancer
/// decrypted the connection, so it is served as the TLS hop. The PROXY
/// header is read as on the main port. HTTP only.
async fn serve_tls_ended(
    listener: TcpListener,
    mode: proxy_protocol::Mode,
    state: GatewayState,
    router: Router,
) {
    accept_loop(listener, "TLS-ended port", |mut stream, peer_addr| {
        let (state, router) = (state.clone(), router.clone());
        async move {
            let peer_addr = match client_addr(&mut stream, peer_addr, mode).await {
                Ok(addr) => addr,
                Err(e) => {
                    debug!(peer = %peer_addr, error = %e, "TLS-ended port: connection closed: no valid PROXY protocol header");
                    return;
                }
            };
            match first_byte(&stream).await {
                Some(byte) if is_postgres_opening(byte) => {
                    debug!(peer = %peer_addr, "TLS-ended port: not a PostgreSQL port; closed");
                }
                Some(_) => {
                    let listener = forwarded::Listener::Main;
                    if let Err(e) =
                        handle_plain_connection(stream, peer_addr, Hop::Tls, listener, state, router)
                            .await
                    {
                        warn!(peer = %peer_addr, error = ?e, "TLS-ended port: connection error");
                    }
                }
                None => {
                    debug!(peer = %peer_addr, "TLS-ended port: connection closed before speaking")
                }
            }
        }
    })
    .await;
}

/// How a proxy request reached the gateway.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Hop {
    /// Plain TCP, the proxy credential in the clear. The self-host default
    /// when the gateway holds no TLS pair.
    Plain {
        /// Whether a session token (`oc_agent_`) is refused here: when the
        /// gateway has a public pair, a new session uses TLS.
        session_token_refused: bool,
    },
    /// Inside TLS on the same port.
    Tls,
}

impl Hop {
    /// The refusal for a session token sent over plain when TLS is
    /// there to use, or `None` to go on. Only the prefix is read, before
    /// any lookup. Other families are refused by the usual check.
    fn refuse_on_plain<B>(
        self,
        req: &Request<B>,
        peer_addr: SocketAddr,
    ) -> Option<Response<axum::body::Body>> {
        let Hop::Plain {
            session_token_refused: true,
        } = self
        else {
            return None;
        };
        let credential = inject::extract_proxy_credential(req)?;
        if context::credentials::Family::of(&credential.token)
            != context::credentials::Family::Session
        {
            return None;
        }
        warn!(
            peer = %peer_addr,
            "proxy request refused: a session token over plain; use the https:// proxy URL"
        );
        Some(proxy::response::proxy_auth_required_use_tls())
    }
}

/// Who is on the other end of a new connection. With the PROXY protocol
/// off it is the socket's peer. With it required, the header in front of
/// the connection says, and a connection without a valid one is refused.
async fn client_addr(
    stream: &mut TcpStream,
    socket_peer: SocketAddr,
    mode: proxy_protocol::Mode,
) -> Result<SocketAddr, proxy_protocol::HeaderError> {
    match mode {
        proxy_protocol::Mode::Off => Ok(socket_peer),
        proxy_protocol::Mode::Required => {
            proxy_protocol::read_client_addr(stream, socket_peer).await
        }
    }
}

/// How long a new connection may stay silent before its first byte decides
/// which protocol it speaks.
const FIRST_BYTE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// The first byte a client sent, without consuming it; `None` when it
/// closed or stayed silent.
async fn first_byte(stream: &TcpStream) -> Option<u8> {
    let mut byte = [0u8; 1];
    match tokio::time::timeout(FIRST_BYTE_TIMEOUT, stream.peek(&mut byte)).await {
        Ok(Ok(1)) => Some(byte[0]),
        _ => None,
    }
}

/// Whether a connection's first byte opens a PostgreSQL session: the high
/// byte of a startup packet's length (always zero, the packets are short)
/// or a TLS handshake (`sslnegotiation=direct`). An HTTP request starts with
/// a method's letter, and nothing else is served on this port.
fn is_postgres_opening(byte: u8) -> bool {
    byte == 0 || byte == dbproxy_postgres::TLS_HANDSHAKE
}

/// Handle a single HTTP client connection.
///
/// Uses a `service_fn` wrapper that intercepts CONNECT requests before they reach
/// the Axum router (CONNECT URIs like `host:port` don't match Axum's path-based routing).
/// All other HTTP routes (vault API, healthz, etc.) go through the Axum router.
///
/// `activity` is marked by the socket under `stream` and travels with each
/// request: a connection becomes at most one tunnel or WebSocket, whose relay
/// asks it whether bytes still move.
async fn handle_connection<S>(
    stream: S,
    activity: Arc<relay::Activity>,
    peer_addr: SocketAddr,
    hop: Hop,
    listener: forwarded::Listener,
    state: GatewayState,
    router: Router,
) -> Result<()>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let io = TokioIo::new(stream);

    let conn = http1::Builder::new()
        .preserve_header_case(true)
        .title_case_headers(true)
        .serve_connection(
            io,
            service_fn(move |mut req: Request<Incoming>| {
                let state = state.clone();
                let router = router.clone();
                req.extensions_mut().insert(Arc::clone(&activity));
                async move {
                    let address_form = req.method() != Method::CONNECT
                        && !is_http_proxy_request(&req)
                        && listener != forwarded::Listener::Internal
                        && address_form::settings()
                            .target(
                                req.headers()
                                    .get(hyper::header::HOST)
                                    .and_then(|h| h.to_str().ok()),
                                req.uri().path_and_query().map_or("/", |pq| pq.as_str()),
                            )
                            .is_some();
                    if address_form {
                        return handle_address_form(req, peer_addr, hop, listener, state).await;
                    }
                    let proxied = req.method() == Method::CONNECT || is_http_proxy_request(&req);
                    // A balancer never sends a proxy request: one on the
                    // forwarded port would have its forwarded headers
                    // trusted where the proxy door never trusts them.
                    if proxied && listener == forwarded::Listener::Forwarded {
                        return Ok(proxy::response::not_on_forwarded_port());
                    }
                    if proxied && listener == forwarded::Listener::Internal {
                        return Ok(proxy::response::not_on_internal_port());
                    }
                    if proxied {
                        if let Some(secs) = proxy::throttle::THROTTLE
                            .blocked(peer_addr.ip(), std::time::Instant::now())
                        {
                            proxy::throttle::THROTTLE.refused(
                                peer_addr.ip(),
                                proxy::throttle::Refusal::Throttled,
                                std::time::Instant::now(),
                            );
                            return Ok(proxy::response::throttled(secs));
                        }
                    }
                    if req.method() == Method::CONNECT {
                        if let Some(refused) = hop.refuse_on_plain(&req, peer_addr) {
                            return Ok(refused);
                        }
                        handle_connect(req, peer_addr, state).await
                    } else if is_http_proxy_request(&req) {
                        if let Some(refused) = hop.refuse_on_plain(&req, peer_addr) {
                            return Ok(refused);
                        }
                        handle_http_proxy(req, peer_addr, state).await
                    } else {
                        // Axum handles all non-proxy routes (healthz, vault API, fallback)
                        let resp: Response<axum::body::Body> = router
                            .oneshot(req)
                            .await
                            .expect("axum router is infallible");
                        Ok(resp)
                    }
                }
            }),
        )
        .with_upgrades();
    tokio::pin!(conn);

    let mut shutdown_signal = shutdown::subscribe();

    // One select, no loop: the signal is monotonic, so once it fires there is
    // nothing left to race against. `graceful_shutdown` turns off keep-alive —
    // an idle connection closes at once, an in-flight request still gets its
    // response, and a CONNECT that has already upgraded is unaffected (its
    // session runs in its own task, under its own guard).
    tokio::select! {
        result = conn.as_mut() => result.context("serving HTTP connection"),
        _ = shutdown_signal.wait() => {
            conn.as_mut().graceful_shutdown();
            conn.await.context("draining HTTP connection")
        }
    }
}

// ── CONNECT handling ────────────────────────────────────────────────────

/// Handle a CONNECT request: authenticate, resolve, then either terminate
/// TLS (the MITM lane, the default) or relay the bytes untouched (the open
/// lane, selected by the proxy username `open`; see `proxy::tunnel`).
///
/// On the plain port the proxy credential is sent in the clear. The same
/// handler serves the TLS hop.
async fn handle_connect(
    mut req: Request<Incoming>,
    peer_addr: SocketAddr,
    state: GatewayState,
) -> Result<Response<axum::body::Body>, anyhow::Error> {
    // Put there by `handle_connection`.
    let activity: Arc<relay::Activity> = req.extensions_mut().remove().unwrap_or_default();

    // First, before the token: the host judged and the host dialed both come
    // from this one parse (see `common::proxy_target`), never the raw string.
    let target = req
        .uri()
        .authority()
        .context("CONNECT request missing host:port")
        .map(|authority| common::proxy_target::parse(authority, 443))?;
    let Ok(target) = target else {
        // Peer only: the refused authority can carry a user:password.
        warn!(peer = %peer_addr, "CONNECT rejected: invalid proxy target");
        return Ok(proxy::response::invalid_proxy_target());
    };
    let host = target.authority();
    let hostname = target.host;

    // Extract the session token from Proxy-Authorization. A CONNECT with
    // no token is refused outright, on either lane: serving it would mean a
    // raw tunnel — bytes copied to any host the client names, with no
    // policy, no injection, and no audit — an open relay wherever this
    // gateway is the only route out of a sandbox network.
    let Some(credential) = inject::extract_proxy_credential(&req).filter(|c| !c.token.is_empty())
    else {
        warn!(
            peer = %peer_addr,
            host = %host,
            "CONNECT rejected: no session token"
        );
        proxy::throttle::THROTTLE.refused(
            peer_addr.ip(),
            proxy::throttle::Refusal::Missing,
            std::time::Instant::now(),
        );
        return Ok(proxy::response::proxy_auth_required());
    };
    let lane = credential.lane();
    // Read before the token moves out of the credential.
    let proxy_user_pin: Option<Arc<str>> = credential.service_id().map(Arc::from);
    let exec_run = credential.exec_run().map(Arc::new);
    let session_token = credential.token;

    // Resolve at CONNECT time for the session identity and the injection posture.
    // DB injection/policy rules are NOT frozen here — they're re-resolved
    // per request inside the MITM tunnel from cache (see mitm.rs).
    let resp = match connect::resolve(
        &session_token,
        &hostname,
        &state.policy_engine,
        &*state.cache,
    )
    .await
    {
        Ok(resp) => resp,
        Err(
            refused @ (ConnectError::InvalidToken
            | ConnectError::StoppedSession
            | ConnectError::PausedSession),
        ) => {
            warn!(peer = %peer_addr, host = %host, "CONNECT rejected: invalid session token");
            proxy::throttle::THROTTLE.refused(
                peer_addr.ip(),
                proxy::throttle::Refusal::of_refused(&session_token, &refused),
                std::time::Instant::now(),
            );
            return Ok(proxy::response::proxy_auth_required());
        }
        Err(ConnectError::Internal(e)) => {
            warn!(peer = %peer_addr, host = %host, error = %format_args!("{e:#}"), "CONNECT rejected: internal error");
            return Ok(proxy::response::bad_gateway());
        }
    };

    // On the MITM lane every session is terminated, even one with no
    // injection rules, so the gateway can intercept auth errors (401/403/
    // 400) and provide actionable guidance (no_service,
    // not_in_session). The open lane trades that for
    // an untouched TLS session: host-level policy and the destination guard
    // still decide the CONNECT, but nothing inside it is seen or injected.
    let connect::ConnectResponse {
        workspace_id,
        organization_id,
        session_id,
        session_name,
        unclaimed_until_ms,
        policy_rules_v2,
        reachable_apps,
        ..
    } = resp;

    let session_span = info_span!("session",
        peer = %peer_addr,
        host = %host,
        lane = ?lane,
        workspace_id = workspace_id.as_deref().unwrap_or("-"),
        org_id = organization_id.as_deref().unwrap_or("-"),
        session = session_name.as_deref().unwrap_or("-"),
        session_id = session_id.as_deref().unwrap_or("-"),
    );

    info!(parent: &session_span, "CONNECT");

    let proxy_ctx = Arc::new(ProxyContext {
        workspace_id,
        organization_id,
        session_id,
        session_name,
        session_token,
        unclaimed_until_ms,
    });

    // The open lane decides everything before the 200: a refusal has to be
    // a readable answer, and a dial failure a 502, not a tunnel that opens
    // and immediately dies.
    let session = match lane {
        inject::ProxyLane::Mitm => Session::Mitm,
        inject::ProxyLane::Open => {
            let opened = proxy::tunnel::open(
                &proxy_ctx,
                &host,
                &policy_rules_v2,
                &reachable_apps,
                &*state.cache,
            )
            .instrument(session_span.clone())
            .await;
            match opened {
                Ok(upstream) => Session::Open(upstream),
                Err(refusal) => return Ok(proxy::tunnel::refusal_response(refusal)),
            }
        }
    };

    let ca = Arc::clone(&state.ca);
    let skip_verify = host_matches_skip_verify(&hostname, &state.skip_verify_hosts);
    // Both legs picked in one branch, deliberately: HTTP and WebSocket dial the
    // same upstreams, so a host they disagree about would mean traffic verified
    // on one protocol and not the other. One branch makes that unrepresentable
    // rather than merely true today.
    let (http_client, ws_connector) = if skip_verify {
        info!(parent: &session_span, "TLS verification skipped (GATEWAY_SKIP_VERIFY_HOSTS)");
        (
            state.http_client_no_verify.clone(),
            state.ws_connector_no_verify.clone(),
        )
    } else {
        (state.http_client.clone(), state.ws_connector.clone())
    };
    let cache = Arc::clone(&state.cache);
    let approval_store = Arc::clone(&state.approval_store);

    // Taken here, before the spawn, so the session is tracked from the moment
    // it is promised rather than from whenever the new task first runs — the
    // accept task's own guard drops as soon as the upgrade is dispatched.
    let session_guard = shutdown::task_guard();

    tokio::spawn(
        async move {
            match hyper::upgrade::on(req).await {
                Ok(upgraded) => {
                    // Both lanes hold the guard. A MITM session is HTTP and
                    // drains like one. A tunnel is a pipe with no completion,
                    // so it ends itself on the signal; the guard makes the
                    // drain wait for it to do so and write its row.
                    let _guard = session_guard;
                    match session {
                        Session::Open(upstream) => {
                            proxy::tunnel::serve(
                                upgraded,
                                upstream,
                                &activity,
                                &proxy_ctx,
                                &host,
                                &state.policy_engine.pool,
                            )
                            .await;
                        }
                        Session::Mitm => {
                            let result = proxy::mitm::mitm(
                                upgraded,
                                activity,
                                &host,
                                &ca,
                                http_client,
                                ws_connector,
                                proxy_user_pin,
                                exec_run,
                                cache,
                                proxy_ctx,
                                approval_store,
                                Arc::clone(&state.policy_engine),
                            )
                            .await;
                            if let Err(e) = result {
                                warn!(host = %host, error = ?e, "connection error");
                            }
                        }
                    }
                }
                Err(e) => {
                    warn!(host = %host, error = %e, "upgrade failed");
                }
            }
        }
        .instrument(session_span),
    );

    // 200 tells the client the tunnel is established.
    Ok(Response::new(axum::body::Body::empty()))
}

/// What a CONNECT becomes once its lane has been decided and, on the open
/// lane, its upstream dialed.
enum Session {
    /// Terminate TLS and serve HTTP inside (`proxy::mitm`).
    Mitm,
    /// Relay bytes to the already-connected upstream (`proxy::tunnel`).
    Open(TcpStream),
}

// ── HTTP proxy handling ─────────────────────────────────────────────────

/// Handle a plain HTTP proxy request (absolute URI like `GET http(s)://host/path`).
///
/// Unlike CONNECT, there is no tunnel upgrade — the gateway reads the request
/// directly, applies credential injection, and forwards upstream over the
/// original scheme (reqwest handles TLS transparently for `https://`).
///
/// On the plain port the proxy credential is sent in the clear, as for
/// [`handle_connect`].
async fn handle_http_proxy(
    req: Request<Incoming>,
    peer_addr: SocketAddr,
    state: GatewayState,
) -> Result<Response<axum::body::Body>, anyhow::Error> {
    // Static-map to avoid borrowing from `req`, which is moved below.
    let scheme: &'static str = match req.uri().scheme_str() {
        Some("https") => "https",
        _ => "http",
    };
    let default_port = if scheme == "https" { 443 } else { 80 };
    // First, before the token, exactly as CONNECT: judged and dialed host
    // come from one parse, and the forward target is rebuilt from it.
    let target = req
        .uri()
        .authority()
        .context("HTTP proxy request missing authority")
        .map(|authority| common::proxy_target::parse(authority, default_port))?;
    let Ok(target) = target else {
        // Peer only: the refused authority can carry a user:password.
        warn!(peer = %peer_addr, "HTTP proxy rejected: invalid proxy target");
        return Ok(proxy::response::invalid_proxy_target());
    };
    let authority = target.authority();

    // The same refusal as CONNECT. Absolute-form is the OTHER way a client
    // reaches an arbitrary host through this proxy — a plain
    // `GET http://host/…` the gateway forwards over the original scheme — so
    // an untokened one is exactly as ungoverned as an untokened tunnel.
    // Refuse it wherever a tunnel would be refused. There is no lane here:
    // the gateway reads this request itself, so the username selects none.
    // It can still name a service (`service-<id>`), as on CONNECT.
    let Some(credential) = inject::extract_proxy_credential(&req).filter(|c| !c.token.is_empty())
    else {
        warn!(
            peer = %peer_addr,
            host = %authority,
            "HTTP proxy rejected: no session token"
        );
        proxy::throttle::THROTTLE.refused(
            peer_addr.ip(),
            proxy::throttle::Refusal::Missing,
            std::time::Instant::now(),
        );
        return Ok(proxy::response::proxy_auth_required());
    };
    serve_proxied(
        req,
        target,
        scheme,
        credential,
        peer_addr,
        state,
        Door::Proxy,
    )
    .await
}

/// Which way a request came in: its credential and the refusal it gets.
#[derive(Debug, Clone, Copy)]
enum Door<'a> {
    /// `Proxy-Authorization`, refused with a 407.
    Proxy,
    /// The address form's `Authorization: Bearer`, refused with a 401.
    /// `base` is the start of the address the client called, up to the host
    /// it names (`https://gateway.example.com/r/`).
    Address { base: &'a str },
}

impl Door<'_> {
    fn unauthenticated(self) -> Response<axum::body::Body> {
        match self {
            Self::Proxy => proxy::response::proxy_auth_required(),
            Self::Address { .. } => proxy::response::bearer_required(),
        }
    }

    /// The door as a call that waits for a person is kept with it, to be
    /// sent again the same way (`proxy::kept`).
    fn kept(&self) -> proxy::kept::Door<'_> {
        match *self {
            Self::Proxy => proxy::kept::Door::Proxy,
            Self::Address { base } => proxy::kept::Door::Address {
                base: std::borrow::Cow::Borrowed(base),
            },
        }
    }

    /// The start of the URL git used to reach `target` through this door,
    /// which the pin git is told of is scoped to (`proxy::git_answer`).
    fn git_remote(self, scheme: &str, target: &common::proxy_target::ProxyTarget) -> String {
        match self {
            Self::Proxy => proxy::git_answer::remote_url(scheme, &target.authority()),
            Self::Address { base } => format!("{base}{}/", target.authority()),
        }
    }
}

/// A request with its upstream and its session token, served the way
/// every proxied request is: the token check, the policy, the injection,
/// the request log. `target` and `scheme` are the upstream the gateway
/// dials. `credential`'s username can name a service for the request
/// (`inject::ProxyCredential::service_id`); the address form has none.
/// Shared by the HTTP proxy and the address form. git shows only a text
/// refusal, so the gateway's own answer to a clone, fetch or push is put in
/// its words (`proxy::git_answer`), and its answer to any other client in the
/// service's error format (`proxy::service_answer`).
async fn serve_proxied(
    mut req: Request<Incoming>,
    target: common::proxy_target::ProxyTarget,
    scheme: &'static str,
    credential: inject::ProxyCredential,
    peer_addr: SocketAddr,
    state: GatewayState,
    door: Door<'_>,
) -> Result<Response<axum::body::Body>, anyhow::Error> {
    proxy::request_path::settle(&mut req);
    // Only a git request's answer is put in git's words, so only a git
    // request keeps its method, path and remote past the request.
    let git = req.uri().path_and_query().and_then(|path| {
        common::git::smart_http(req.method().as_str(), path.as_str())?;
        Some((
            req.method().clone(),
            path.to_string(),
            door.git_remote(scheme, &target),
        ))
    });
    let shape = proxy::service_answer::Shape::of(&target.host, &req);
    let resp =
        serve_proxied_request(req, target, scheme, credential, peer_addr, state, door).await?;
    let Some((method, path, remote)) = git else {
        return Ok(proxy::service_answer::readable_axum(shape, resp).await);
    };
    Ok(proxy::git_answer::readable_axum(method.as_str(), &path, || remote, resp).await)
}

/// The body of [`serve_proxied`], before its answer is put in git's words:
/// the session is found by its token, then the request is served for it
/// ([`serve_resolved`]).
async fn serve_proxied_request(
    req: Request<Incoming>,
    target: common::proxy_target::ProxyTarget,
    scheme: &'static str,
    credential: inject::ProxyCredential,
    peer_addr: SocketAddr,
    state: GatewayState,
    door: Door<'_>,
) -> Result<Response<axum::body::Body>, anyhow::Error> {
    let proxy_user_pin = credential.service_id().map(str::to_owned);
    let exec_run = credential.exec_run();
    let session_token = credential.token;

    let connection_id = connect::extract_service_id(req.headers());
    let pins = connect::ServicePins {
        header: connection_id.as_deref(),
        proxy_user: proxy_user_pin.as_deref(),
    };

    // The key the request names is read, even one the cached answer left
    // unread because no request had named it (same law as the MITM path).
    let named: Vec<&str> = pins.named().into_iter().collect();
    let mut resolved = match connect::resolve_naming(
        &session_token,
        &target.host,
        &state.policy_engine,
        &*state.cache,
        &named,
    )
    .await
    {
        Ok(resp) => resp,
        Err(
            refused @ (ConnectError::InvalidToken
            | ConnectError::StoppedSession
            | ConnectError::PausedSession),
        ) => {
            warn!(peer = %peer_addr, host = %target.authority(), "HTTP proxy rejected: invalid session token");
            proxy::throttle::THROTTLE.refused(
                peer_addr.ip(),
                proxy::throttle::Refusal::of_refused(&session_token, &refused),
                std::time::Instant::now(),
            );
            return Ok(door.unauthenticated());
        }
        Err(ConnectError::Internal(e)) => {
            warn!(peer = %peer_addr, host = %target.authority(), error = %format_args!("{e:#}"), "HTTP proxy rejected: internal error");
            return Ok(proxy::response::bad_gateway());
        }
    };

    // Who is asking, for every answer from here on (the request log, the
    // agent-facing links). Taken out of `resolved` once.
    let proxy_ctx = ProxyContext {
        workspace_id: resolved.workspace_id.take(),
        organization_id: resolved.organization_id.take(),
        session_id: resolved.session_id.take(),
        session_name: resolved.session_name.take(),
        session_token,
        unclaimed_until_ms: resolved.unclaimed_until_ms,
    };
    serve_resolved(
        req,
        target,
        scheme,
        proxy_ctx,
        resolved,
        pins,
        exec_run.as_ref(),
        &peer_addr,
        &state,
        &door.kept(),
        None,
    )
    .await
}

/// The client a request to `hostname` goes upstream with: the one that
/// checks the upstream's certificate, unless the host is one the operator
/// set to go unchecked (`GATEWAY_SKIP_VERIFY_HOSTS`).
fn upstream_client(state: &GatewayState, scheme: &str, hostname: &str) -> reqwest::Client {
    if scheme == "https" && host_matches_skip_verify(hostname, &state.skip_verify_hosts) {
        state.http_client_no_verify.clone()
    } else {
        state.http_client.clone()
    }
}

/// Serve a request of a session that is already found and resolved: one an
/// agent just made through the proxy or the address form, or a kept call a
/// person approved (`approved`), which the gateway sends for the session by
/// its row (`kept_send`). `exec_run` is the run of a command the agent's
/// proxy username said its calls belong to
/// (`inject::ProxyCredential::exec_run`). `peer_addr` is who is on the other
/// end, for the logs.
#[allow(clippy::too_many_arguments)]
async fn serve_resolved<B: proxy::forward::RequestBody>(
    req: Request<B>,
    target: common::proxy_target::ProxyTarget,
    scheme: &'static str,
    proxy_ctx: ProxyContext,
    mut resolved: connect::ConnectResponse,
    pins: connect::ServicePins<'_>,
    exec_run: Option<&common::exec_run::ExecRun>,
    peer_addr: &(dyn std::fmt::Display + Sync),
    state: &GatewayState,
    door: &proxy::kept::Door<'_>,
    approved: Option<&proxy::kept::Approved>,
) -> Result<Response<axum::body::Body>, anyhow::Error> {
    let authority = target.authority();
    let hostname = target.host;
    // Owned: `req` is moved into forwarding below, and the transport-failure
    // answer still needs the path and method (and the start, for its row).
    let req_path = req.uri().path_and_query().map(|pq| pq.to_string());
    let req_method = req.method().clone();
    let start = std::time::Instant::now();

    // Custom secrets filling the same slot are disambiguated first (same law
    // as the MITM path, `mitm::resolve_rules`).
    let connection_id = pins
        .choose(&resolved.injection_rules, &resolved.app_connections)
        .map(str::to_owned);
    // A pin that names nothing here is refused before anything is chosen
    // (same law as the MITM path).
    if let Some(connections) = connect::unknown_pin_choices(
        connection_id.as_deref(),
        &resolved.injection_rules,
        &resolved.app_connections,
        &hostname,
    ) {
        let cid = connection_id.as_deref().unwrap_or("");
        return Ok(proxy::response::service_not_found_axum(cid, &connections));
    }
    let rests = match proxy_ctx.organization_id.as_deref() {
        Some(organization_id) => {
            proxy::llm_chain::rests(
                &*state.cache,
                organization_id,
                proxy_ctx.session_id.as_deref(),
                &resolved.injection_rules,
                std::time::SystemTime::now(),
            )
            .await
        }
        None => inject::llm_choice::Rests::new(),
    };
    let (connection_id, secret_choices, llm_fallbacks) = match connect::select_secret_rules(
        std::mem::take(&mut resolved.injection_rules),
        &resolved.app_connections,
        &hostname,
        req_path.as_deref(),
        connection_id.as_deref(),
        &rests,
    ) {
        connect::SecretSelection::Rules {
            rules,
            app_pin,
            advertised,
            unavailable,
            llm_fallbacks,
        } => {
            resolved.injection_rules = rules;
            (resolved.credential_unavailable, resolved.credential_skipped) =
                connect::unread_for_request(
                    resolved.credential_unavailable.take(),
                    resolved.credential_skipped,
                    unavailable,
                );
            (app_pin, advertised, llm_fallbacks)
        }
        connect::SecretSelection::Ambiguous(connections) => {
            return Ok(proxy::response::multiple_services_axum(&connections));
        }
        connect::SecretSelection::NotFound(connections) => {
            let cid = connection_id.as_deref().unwrap_or("");
            return Ok(proxy::response::service_not_found_axum(cid, &connections));
        }
    };

    // Per-request app connection disambiguation — app rules MERGE with the
    // secret rules (see inject::merge_injection_rules; #428). When the secret
    // rules already serve this request's path, app-side escalations are
    // best-effort no-ops rather than failures of a request the secret alone
    // satisfies.
    let mut resolved_finalizer: Option<apps::RequestFinalizer> = None;
    let mut resolved_body_transform: Option<apps::BodyTransform> = None;
    // Granular-access policy of the connection that wins injection (if any).
    let mut resolved_access_limit: Option<serde_json::Value> = None;
    // Id of the connection that wins injection — same attribution law as
    // `resolved_access_limit`; unlike `connection_label` below, it MUST be
    // threaded (policy decisions bind to it).
    let mut resolved_connection_id: Option<String> = None;
    // Its provider, for request-log attribution (see `ResolvedRules`).
    let mut resolved_provider: Option<String> = None;
    // Connections whose credential is minted only after the request is allowed.
    let mut pending_injections: Vec<proxy::connect::PendingInjection> = Vec::new();
    // Host-gated connections that refused this request (wrong host) — see
    // `ResolvedRules::host_mismatch`.
    let mut host_mismatch: Option<Vec<proxy::connect::ServiceChoice>> = None;
    if !resolved.app_connections.is_empty() {
        // A resolved credential is cached under these two ids, so neither
        // is ever made up: without them nothing is resolved, as on the
        // MITM door.
        let (Some(organization_id), Some(vault_id)) = (
            proxy_ctx.organization_id.as_deref(),
            proxy_ctx.workspace_id.as_deref(),
        ) else {
            warn!(peer = %peer_addr, host = %authority, "proxy request refused: the session has no vault or no organization");
            return Ok(proxy::response::bad_gateway());
        };
        let request_path = req_path.as_deref();
        let secret_rules = std::mem::take(&mut resolved.injection_rules);
        let secrets_serve = inject::rules_serve_path(&secret_rules, request_path);
        let mut app_rules: Vec<inject::InjectionRule> = Vec::new();
        match state
            .policy_engine
            .resolve_app_injection_for_request(
                &resolved.app_connections,
                &hostname,
                request_path,
                connection_id.as_deref(),
                organization_id,
                vault_id,
                &*state.cache,
            )
            .await
        {
            Ok(AppConnectionResult::Rules {
                rules,
                finalizer,
                body_transform,
                access_limit,
                connection_id: winning_connection_id,
                provider,
                pending,
                ..
            }) => {
                app_rules = rules;
                pending_injections = pending;
                resolved_finalizer = finalizer;
                resolved_body_transform = body_transform;
                resolved_access_limit = access_limit;
                resolved_provider = winning_connection_id.is_some().then_some(provider);
                resolved_connection_id = winning_connection_id;
            }
            Ok(AppConnectionResult::Ambiguous { connections }) => {
                if !secrets_serve {
                    return Ok(proxy::response::multiple_services_axum(&connections));
                }
                debug!(host = %authority, "app connections ambiguous; secret rules serve this path");
            }
            Ok(AppConnectionResult::MultipleProviders { connections }) => {
                if !secrets_serve {
                    return Ok(proxy::response::multiple_services_axum(&connections));
                }
                debug!(host = %authority, "multiple providers match; secret rules serve this path");
            }
            Ok(AppConnectionResult::NotFound { connections }) => {
                if !secrets_serve {
                    let cid = connection_id.as_deref().unwrap_or("");
                    return Ok(proxy::response::service_not_found_axum(cid, &connections));
                }
                debug!(host = %authority, "requested connection not found; secret rules serve this path");
            }
            Ok(AppConnectionResult::NeedsReconnect { connection }) => {
                if !secrets_serve {
                    info!(peer = %peer_addr, host = %authority, connection_id = %connection.id, "HTTP proxy: connection needs reconnect; request not forwarded");
                    proxy::hooks::record_needs_reconnect(
                        &proxy_ctx,
                        &hostname,
                        req_method.as_str(),
                        req_path.as_deref().unwrap_or("/"),
                        start,
                    );
                    return Ok(proxy::response::service_needs_reconnect_axum(
                        &connection,
                        proxy_ctx.workspace_id.as_deref(),
                    ));
                }
                debug!(host = %authority, "connection needs reconnect; secret rules serve this path");
            }
            Ok(AppConnectionResult::NoConnections) => {}
            // Nothing injects, exactly as `NoConnections`; the choices ride
            // along so a downstream failure can be explained (#1137).
            Ok(AppConnectionResult::HostMismatch { connections }) => {
                host_mismatch = Some(connections);
            }
            Err(e) => {
                if !secrets_serve {
                    warn!(peer = %peer_addr, host = %authority, error = ?e, "HTTP proxy: app connection resolution failed");
                    return Ok(proxy::response::bad_gateway());
                }
                warn!(peer = %peer_addr, host = %authority, error = ?e, "HTTP proxy: app resolution failed; proceeding with secret rules");
            }
        }
        resolved.injection_rules = inject::merge_injection_rules(app_rules, secret_rules);
    }

    // No credential over plain http://. Here, after every source of a
    // credential (secrets, app connections, pending mints) and
    // before anything is dialed: a request that would carry one is refused
    // unless each was allowed over clear text. A skipped credential refuses
    // too, so the answer does not flip when its key comes back. A websocket
    // upgrade over http:// takes this branch as well.
    if scheme == "http"
        && !inject::cleartext_allowed(
            &resolved.injection_rules,
            pending_injections.iter().map(|p| &p.conn.allow_plain_http),
            resolved.credential_skipped,
        )
    {
        let path = req_path.as_deref().unwrap_or("/");
        let log_path = path.split('?').next().unwrap_or(path);
        warn!(peer = %peer_addr, host = %authority, path = %log_path, "HTTP proxy: credential refused over plain http; request not forwarded");
        proxy::hooks::record_cleartext_refused(&proxy_ctx, &hostname, req_method.as_str(), path);
        return Ok(proxy::response::cleartext_refused_axum(
            &hostname, &authority, path,
        ));
    }

    let session_span = info_span!("session",
        peer = %peer_addr,
        host = %authority,
        workspace_id = proxy_ctx.workspace_id.as_deref().unwrap_or("-"),
        org_id = proxy_ctx.organization_id.as_deref().unwrap_or("-"),
        session = proxy_ctx.session_name.as_deref().unwrap_or("-"),
        session_id = proxy_ctx.session_id.as_deref().unwrap_or("-"),
    );

    info!(
        parent: &session_span,
        scheme = %scheme,
        injection_count = resolved.injection_rules.len(),
        "HTTP_PROXY"
    );

    // Non-injecting alias host: report the bound host (see mitm::resolve_rules).
    let host_mismatch =
        host_mismatch.or_else(|| proxy::connect::alias_host_choices(&resolved.alias_connections));

    let rules = proxy::mitm::ResolvedRules {
        injection_rules: resolved.injection_rules,
        llm_fallbacks,
        pending_injections,
        source_values: resolved.source_values,
        policy_rules_v2: resolved.policy_rules_v2,
        reachable_apps: resolved.reachable_apps,
        not_in_session: resolved.not_in_session,
        withheld: resolved.withheld,
        credential_unavailable: resolved.credential_unavailable,
        credential_skipped: resolved.credential_skipped,
        intercept_token: None,
        plan: resolved.plan,
        rewrite_host: None,
        connection_label: None,
        finalizer: resolved_finalizer,
        body_transform: resolved_body_transform,
        access_limit: resolved_access_limit,
        github_org_access: proxy::github_org_access::record_for(
            &resolved.app_connections,
            resolved_connection_id.as_deref(),
        ),
        winning_account_version: proxy::connect::account_version_of(
            &resolved.app_connections,
            resolved_connection_id.as_deref(),
        ),
        winning_connection_id: resolved_connection_id,
        winning_provider: resolved_provider,
        host_mismatch,
    };

    // The address form sends nothing without a service for the host: the
    // agent named the host itself, so a request the gateway adds nothing
    // to would make it an open relay. Refused before anything is dialed,
    // saying what the vault has for the host (a service the session was not
    // given, one a permission withholds) or that it has nothing.
    if matches!(door, proxy::kept::Door::Address { .. })
        && rules.injection_rules.is_empty()
        && rules.pending_injections.is_empty()
    {
        let path = req_path.as_deref().unwrap_or("/");
        // An unclaimed account is told to be claimed, as on every other way
        // out: its vault is nobody's yet, so a link to add the app there
        // would open for no person.
        if let Some(resp) = proxy::unclaimed::refuse(
            &proxy_ctx,
            &authority,
            req_method.as_str(),
            path,
            0,
            &*state.cache,
        )
        .await
        {
            return Ok(resp.map(axum::body::Body::new));
        }
        let log_path = path.split('?').next().unwrap_or(path);
        let (error, refusal) =
            proxy::forward::no_credential_refusal(&hostname, log_path, &rules, &proxy_ctx);
        warn!(peer = %peer_addr, host = %authority, path = %log_path, error, "address form: no credential for this host; request not forwarded");
        return Ok(refusal.map(axum::body::Body::new));
    }

    let http_client = upstream_client(state, scheme, &hostname);

    // Where the request came in, or the approval it goes out with.
    let entry = match approved {
        Some(approved) => proxy::kept::Entry::Approved(approved),
        None => proxy::kept::Entry::Agent(proxy::kept::Origin {
            door,
            authority: &authority,
            proxy_user_pin: pins.proxy_user,
            exec_run,
        }),
    };
    let forwarded = async {
        proxy::forward::forward_request(
            req,
            &authority, // forward target (the HTTP-proxy path never host-rewrites)
            &hostname,  // policy_host: host the rules were assembled from
            scheme,
            http_client,
            &rules,
            &*state.cache,
            &proxy_ctx,
            &state.approval_store,
            &state.policy_engine,
            entry,
        )
        .await
    }
    .instrument(session_span)
    .await;

    let mut resp = match forwarded {
        Ok(resp) => resp,
        // Same law as the MITM path (`mitm::transport_failure_response`): a
        // request that could not be delivered because it went to a host none
        // of the agent's host-gated connections is bound to is answered with
        // the bound host, not an opaque failure (#1137).
        Err(e) => {
            if let Some(connections) = rules.host_mismatch.as_deref() {
                warn!(peer = %peer_addr, host = %authority, error = ?e, "HTTP proxy: forwarding failed on a mismatched connection host");
                let path = req_path.as_deref().unwrap_or("/");
                proxy::hooks::record_host_mismatch_failure(
                    &proxy_ctx,
                    &hostname,
                    req_method.as_str(),
                    path,
                    start,
                );
                return Ok(proxy::response::service_host_mismatch_axum(
                    &hostname,
                    path,
                    connections,
                ));
            }
            return Err(e);
        }
    };

    connect::inject_services_header(&mut resp, &resolved.app_connections, &secret_choices);
    connect::mark_credential_unavailable(&mut resp, rules.credential_skipped);

    Ok(resp.map(axum::body::Body::new))
}

// ── The address form ────────────────────────────────────────────────────

/// `https://<gateway>/<host>/<path>` or `/r/<host>/<path>`: the upstream
/// named in the path, the session's token as a bearer token. Served by
/// [`serve_proxied`] exactly as a proxied request, then its answer's
/// `Location`, `Link` and `Set-Cookie` are rewritten ([`address_form`]).
async fn handle_address_form(
    mut req: Request<Incoming>,
    socket_peer: SocketAddr,
    hop: Hop,
    listener: forwarded::Listener,
    state: GatewayState,
) -> Result<Response<axum::body::Body>, anyhow::Error> {
    let settings = address_form::settings();
    // The client: the socket's peer (the PROXY header's address when that
    // is required), or the balancer's last X-Forwarded-For entry on the
    // forwarded port. Read before anything, for the throttle.
    let peer_addr = listener.client_addr(req.headers(), socket_peer);
    // The client's own hop: TLS here, or ended by the balancer in front of
    // the forwarded port.
    let encrypted = hop == Hop::Tls || listener.client_hop_encrypted(req.headers());
    let now = std::time::Instant::now();
    if let Some(secs) = proxy::throttle::THROTTLE.blocked(peer_addr.ip(), now) {
        proxy::throttle::THROTTLE.refused(peer_addr.ip(), proxy::throttle::Refusal::Throttled, now);
        return Ok(proxy::response::throttled(secs));
    }

    let host_header = req
        .headers()
        .get(hyper::header::HOST)
        .and_then(|h| h.to_str().ok())
        .map(str::to_string);
    let path_and_query = req
        .uri()
        .path_and_query()
        .map_or_else(|| "/".to_string(), |pq| pq.as_str().to_string());
    let Some(form) = settings.target(host_header.as_deref(), &path_and_query) else {
        return Ok(proxy::response::invalid_proxy_target());
    };
    let upstream = match form.upstream(settings) {
        Ok(upstream) => upstream,
        Err(reason) => {
            // Peer only: the refused path can carry anything.
            warn!(peer = %peer_addr, reason = ?reason, "address form rejected: not a plain host");
            return Ok(proxy::response::invalid_proxy_target());
        }
    };
    // The address form's own start, for the rewritten links: the scheme the
    // client used, the host it named.
    let base = {
        let proto = if encrypted { "https" } else { "http" };
        let host = host_header.as_deref().unwrap_or("localhost");
        if form.prefixed {
            format!("{proto}://{host}/r/")
        } else {
            format!("{proto}://{host}/")
        }
    };

    let Ok(uri) =
        format!("https://{}{}", upstream.authority, upstream.path_and_query).parse::<hyper::Uri>()
    else {
        return Ok(proxy::response::invalid_proxy_target());
    };
    *req.uri_mut() = uri;
    let Ok(authority) = upstream.authority.parse::<hyper::http::uri::Authority>() else {
        return Ok(proxy::response::invalid_proxy_target());
    };
    let Ok(target) = common::proxy_target::parse(&authority, 443) else {
        return Ok(proxy::response::invalid_proxy_target());
    };

    // Known before the token is read, so a refusal is in the format of the
    // service's client too.
    let shape = proxy::service_answer::Shape::of(&target.host, &req);

    // The credential: a bearer oc_agent_ only. Every other family, and none,
    // is the same 401.
    let token = address_form::bearer(req.headers()).map(str::to_string);
    let refusal = match token.as_deref() {
        None => Some(proxy::throttle::Refusal::Missing),
        Some(t) if context::credentials::Family::of(t) != context::credentials::Family::Session => {
            Some(proxy::throttle::Refusal::of_token(t))
        }
        Some(_) => None,
    };
    if let Some(kind) = refusal {
        warn!(peer = %peer_addr, host = %upstream.authority, "address form rejected: no session token");
        proxy::throttle::THROTTLE.refused(peer_addr.ip(), kind, now);
        let resp = proxy::response::bearer_required();
        return Ok(proxy::service_answer::readable_axum(shape, resp).await);
    }
    let session_token = token.unwrap_or_default();
    // A session token over plain, to a gateway that serves TLS: refused,
    // the same rule as the proxy's (`Hop::refuse_on_plain`), unless the
    // balancer in front of the forwarded port ended TLS.
    let refusing = hop
        == (Hop::Plain {
            session_token_refused: true,
        });
    if refusing && !encrypted {
        warn!(peer = %peer_addr, "address form rejected: a session token over plain; use the https:// address");
        let resp = proxy::response::bearer_required_use_tls();
        return Ok(proxy::service_answer::readable_axum(shape, resp).await);
    }

    // Never sent on: the session's token and the balancer's headers.
    for name in address_form::REMOVED_REQUEST_HEADERS {
        req.headers_mut().remove(*name);
    }

    // A bearer has no username, so the address form names no service.
    let credential = inject::ProxyCredential {
        user: None,
        token: session_token,
    };
    let mut resp = serve_proxied(
        req,
        target,
        "https",
        credential,
        peer_addr,
        state,
        Door::Address { base: &base },
    )
    .await?;
    address_form::rewrite_response_headers(resp.headers_mut(), &base, &upstream.authority);
    Ok(resp)
}

// ── Helpers ─────────────────────────────────────────────────────────────

// `strip_port` lives in `common`; re-exported so existing paths hold.
pub use common::util::strip_port;

// ── Tests ───────────────────────────────────────────────────────────────

#[cfg(test)]
#[path = "client_activity_tests.rs"]
mod client_activity_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    /// The URL git used, which its pin is scoped to: the upstream for the
    /// proxy, the gateway's own address for the address form.
    #[test]
    fn git_remote_is_the_url_git_used_through_each_door() {
        let target = |authority: &str, port| {
            common::proxy_target::parse(&authority.parse().unwrap(), port).unwrap()
        };
        assert_eq!(
            Door::Proxy.git_remote("http", &target("github.com", 80)),
            "http://github.com/"
        );
        assert_eq!(
            Door::Proxy.git_remote("http", &target("git.local:8080", 80)),
            "http://git.local:8080/"
        );
        let address = Door::Address {
            base: "https://gateway.example.com/r/",
        };
        assert_eq!(
            address.git_remote("https", &target("github.com", 443)),
            "https://gateway.example.com/r/github.com/"
        );
    }

    /// Named for what it actually checks. An earlier version looped over both
    /// modes asserting only this, which a `build_ws_tls_config` that ignored
    /// its argument would have passed — the claim in the name has to be one
    /// the assertions can fail on. Which config a host *gets* is a behavioral
    /// claim, pinned end to end by the gateway-e2e suite against a self-signed
    /// upstream; rustls exposes no way to read a config's verifier back out.
    #[test]
    fn ws_tls_config_sets_http11_alpn() {
        ca::install_crypto_provider();

        // ALPN is what makes the upstream answer HTTP/1.1 rather than
        // negotiating h2, which cannot carry an upgrade.
        let config = build_ws_tls_config(false);
        assert_eq!(config.alpn_protocols, vec![b"http/1.1".to_vec()]);
    }

    /// The dangerous branch takes a different builder chain, so it can fail to
    /// construct on its own — and it is the branch that almost never runs.
    #[test]
    fn ws_tls_config_builds_the_no_verify_branch() {
        ca::install_crypto_provider();

        let config = build_ws_tls_config(true);
        assert_eq!(config.alpn_protocols, vec![b"http/1.1".to_vec()]);
    }

    #[tokio::test]
    async fn healthz_reports_status_and_version() {
        let axum::Json(body) = healthz().await;
        assert_eq!(body["status"], "ok");
        assert!(
            body["version"].as_str().is_some_and(|v| !v.is_empty()),
            "healthz must report a non-empty version string",
        );
    }

    /// Verify that the production HTTP client does not follow redirects.
    /// A proxy must forward 3xx responses to the client so the client's HTTP
    /// library can see the full redirect chain (intermediate headers, etc.).
    #[tokio::test]
    async fn http_client_does_not_follow_redirects() {
        // Arrange: spin up a tiny server that always returns 302.
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test server");
        let addr = listener.local_addr().expect("local addr");

        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                use std::io::{Read, Write};
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let resp = "HTTP/1.1 302 Found\r\n\
                            Location: http://example.com/other\r\n\
                            X-Repo-Commit: abc123\r\n\
                            Content-Length: 0\r\n\r\n";
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        // Act: use the same client the gateway uses in production.
        let client = build_http_client(false);
        let resp = client
            .get(format!("http://{addr}/test"))
            .send()
            .await
            .expect("send request");

        // Assert: 302 is returned as-is, not followed.
        assert_eq!(resp.status(), 302, "proxy client must not follow redirects");
        assert_eq!(
            resp.headers().get("location").and_then(|v| v.to_str().ok()),
            Some("http://example.com/other"),
        );
        // Intermediate headers like X-Repo-Commit must be visible to the client.
        assert_eq!(
            resp.headers()
                .get("x-repo-commit")
                .and_then(|v| v.to_str().ok()),
            Some("abc123"),
        );
    }

    // ── host_matches_skip_verify ─────────────────────────────────────────

    #[test]
    fn skip_verify_exact_match() {
        let patterns = vec!["internal.corp".to_string()];
        assert!(host_matches_skip_verify("internal.corp", &patterns));
        assert!(!host_matches_skip_verify("other.corp", &patterns));
        assert!(!host_matches_skip_verify("sub.internal.corp", &patterns));
    }

    #[test]
    fn skip_verify_wildcard_matches_subdomains_only() {
        let patterns = vec!["*.internal.corp".to_string()];
        assert!(host_matches_skip_verify("foo.internal.corp", &patterns));
        assert!(host_matches_skip_verify("a.b.internal.corp", &patterns));
        assert!(!host_matches_skip_verify("internal.corp", &patterns));
        assert!(!host_matches_skip_verify("notinternal.corp", &patterns));
        assert!(!host_matches_skip_verify("evil-internal.corp", &patterns));
    }

    #[test]
    fn skip_verify_case_insensitive_host() {
        // Patterns are pre-lowercased by parse_skip_verify_hosts.
        // The match function lowercases the host input.
        let patterns = vec!["internal.corp".to_string()];
        assert!(host_matches_skip_verify("INTERNAL.CORP", &patterns));
        assert!(host_matches_skip_verify("Internal.Corp", &patterns));
        assert!(host_matches_skip_verify("internal.corp", &patterns));
    }

    #[test]
    fn skip_verify_empty_patterns_never_matches() {
        assert!(!host_matches_skip_verify("anything.com", &[]));
    }

    // ── the plain-port rule ─────────────────────────────────────────────

    fn proxy_request(token: &str) -> Request<()> {
        use base64::Engine as _;
        let auth = base64::engine::general_purpose::STANDARD.encode(format!("x:{token}"));
        Request::builder()
            .method(Method::CONNECT)
            .uri("api.example.test:443")
            .header("proxy-authorization", format!("Basic {auth}"))
            .body(())
            .unwrap()
    }

    #[test]
    fn the_plain_port_refuses_only_a_session_token_and_only_with_tls_set() {
        let peer: SocketAddr = "127.0.0.1:1".parse().unwrap();
        let refusing = Hop::Plain {
            session_token_refused: true,
        };
        let open = Hop::Plain {
            session_token_refused: false,
        };
        let agent = proxy_request("oc_agent_abc_def");
        let refused = refusing.refuse_on_plain(&agent, peer).expect("refused");
        assert_eq!(refused.status(), StatusCode::PROXY_AUTHENTICATION_REQUIRED);
        assert!(open.refuse_on_plain(&agent, peer).is_none());
        assert!(Hop::Tls.refuse_on_plain(&agent, peer).is_none());
        // Every other family goes on to the usual check, which refuses
        // the ones that are not an agent's with the usual 407.
        for token in [
            "tok_old",
            "tkn_older",
            "oc_key_x_y",
            "oc_auth_x_y",
            "oc_device_x_y",
            "oc_x",
            "junk",
        ] {
            assert!(
                refusing
                    .refuse_on_plain(&proxy_request(token), peer)
                    .is_none(),
                "{token}"
            );
        }
        // No credential at all: the handler's own refusal.
        let bare = Request::builder()
            .method(Method::CONNECT)
            .uri("api.example.test:443")
            .body(())
            .unwrap();
        assert!(refusing.refuse_on_plain(&bare, peer).is_none());
    }

    // ── is_http_proxy_request ──────────────────────────────────────────

    #[test]
    fn http_proxy_detected_for_absolute_uri() {
        let req = Request::builder()
            .uri("http://api.local:8080/v1/data")
            .body(())
            .unwrap();
        assert!(is_http_proxy_request(&req));
    }

    #[test]
    fn http_proxy_not_detected_for_relative_uri() {
        let req = Request::builder().uri("/healthz").body(()).unwrap();
        assert!(!is_http_proxy_request(&req));
    }

    #[test]
    fn http_proxy_detected_for_https_absolute_uri() {
        // axios v1.x with HTTPS_PROXY sends absolute-form https:// instead of CONNECT
        let req = Request::builder()
            .uri("https://api.example.com/data")
            .body(())
            .unwrap();
        assert!(is_http_proxy_request(&req));
    }

    #[test]
    fn http_proxy_not_detected_for_other_schemes() {
        // Non-http(s) schemes (ws://, ftp://, etc.) shouldn't be treated
        // as HTTP proxy requests.
        let req = Request::builder()
            .uri("ws://api.example.com/data")
            .body(())
            .unwrap();
        assert!(!is_http_proxy_request(&req));
    }

    #[test]
    fn a_decision_whose_organization_cannot_be_read_is_503_not_404() {
        let (status, _) = decision_organization(Err(anyhow::anyhow!("db down")))
            .expect_err("a failed lookup refuses");
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            decision_organization(Ok(None)).expect("no organization"),
            ""
        );
        assert_eq!(
            decision_organization(Ok(Some("org-1".into()))).expect("found"),
            "org-1"
        );
    }

    // ── classify_decision_lookup ───────────────────────────────────────

    fn pending_in(workspace_id: &str) -> PendingApproval {
        PendingApproval {
            id: "ap-1".to_string(),
            organization_id: "org-1".to_string(),
            workspace_id: workspace_id.to_string(),
            session_id: "sess-1".to_string(),
            session_name: "session".to_string(),
            method: "POST".to_string(),
            scheme: "https".to_string(),
            host: "api.example.com".to_string(),
            path: "/v1/send".to_string(),
            headers: Default::default(),
            body_preview: None,
            summary: None,
            raw_body: None,
            app: None,
            batch: None,
            rule_id: None,
            always_allow_tool: None,
            kept: None,
            command: None,
            created_at: 0,
            expires_at: u64::MAX,
        }
    }

    /// The everyday miss — expired, already decided, or a post-settlement
    /// re-submit (#1074). Must be told apart from the tenant-fence arm in the
    /// logs, so it gets its own variant.
    #[test]
    fn decision_lookup_miss_is_not_found() {
        assert_eq!(
            classify_decision_lookup(None, "ws-1"),
            DecisionLookup::NotFound
        );
    }

    #[test]
    fn decision_lookup_same_workspace_is_pending() {
        let a = pending_in("ws-1");
        assert_eq!(
            classify_decision_lookup(Some(&a), "ws-1"),
            DecisionLookup::Pending
        );
    }

    /// A hit under another workspace's scope is a fencing signal: the wire
    /// answer stays 404 (no existence oracle), the log names the mismatch.
    #[test]
    fn decision_lookup_other_workspace_is_wrong_workspace() {
        let a = pending_in("ws-other");
        assert_eq!(
            classify_decision_lookup(Some(&a), "ws-1"),
            DecisionLookup::WrongWorkspace {
                stored_workspace_id: "ws-other"
            }
        );
    }
}

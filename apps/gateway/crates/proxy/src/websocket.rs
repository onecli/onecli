//! WebSocket proxy: detect upgrade requests, inject credentials into the
//! handshake, connect to the upstream server, and pipe frames bidirectionally.
//!
//! This module runs alongside [`super::forward`] inside the MITM HTTP/1.1
//! service. When a WebSocket upgrade is detected, the request is routed here
//! instead of the normal reqwest-based forwarding path.

use std::sync::Arc;

use anyhow::{Context, Result};
use http_body_util::{Either, Full};
use hyper::body::{Bytes, Incoming};
use hyper::client::conn::http1;
use hyper::header::{HeaderName, HeaderValue};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tracing::{info, warn};

use cache::CacheStore;
use policy::PolicyDecision;

use super::hooks;
use super::mitm::ResolvedRules;
use super::relay;
use super::response;
use context::ProxyContext;

const WEBSOCKET_HANDSHAKE_HEADERS: &[&str] = &[
    "upgrade",
    "connection",
    "sec-websocket-key",
    "sec-websocket-version",
    "sec-websocket-protocol",
    "sec-websocket-extensions",
    "origin",
];

const WEBSOCKET_RESPONSE_HEADERS: &[&str] = &[
    "upgrade",
    "connection",
    "sec-websocket-accept",
    "sec-websocket-protocol",
    "sec-websocket-extensions",
];

pub fn is_websocket_upgrade(req: &Request<Incoming>) -> bool {
    let has_upgrade = req
        .headers()
        .get("upgrade")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));

    let has_connection = req
        .headers()
        .get("connection")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("upgrade"));

    has_upgrade && has_connection
}

/// A header the upgrade passes on: its handshake headers, and what an HTTP
/// request passes on (`forward.rs`). One rule for both lanes, so a header
/// the gateway keeps to itself (its own routing and AWS headers among them)
/// is stripped from both.
fn is_websocket_forwarded_header(name: &HeaderName) -> bool {
    WEBSOCKET_HANDSHAKE_HEADERS.contains(&name.as_str())
        || crate::forward::is_forwarded_request_header(name)
}

// 9/7: this leg needs the same request context `forward_request` does, plus the
// upstream connector resolved at CONNECT and the client socket's clock.
// `expect` rather than `allow` so the attribute is removed by CI the day a
// refactor drops the count back under.
#[expect(clippy::too_many_arguments)]
pub async fn handle_websocket(
    mut req: Request<Incoming>,
    host: &str,
    // The original, pre-rewrite host the policy rules match against (the effective
    // `host` may be app-rewritten) — mirrors `forward_request`'s `policy_host`.
    policy_host: &str,
    rules: &ResolvedRules,
    // Shared, so an open socket can check its services again later.
    shared_cache: &Arc<dyn CacheStore>,
    engine: &Arc<crate::connect::PolicyEngine>,
    proxy_ctx: &Arc<ProxyContext>,
    // Resolved at CONNECT time against the operator's skip-verify configuration,
    // so this leg trusts exactly what the HTTP leg trusts.
    connector: &TlsConnector,
    // Marked by the client's socket. The upstream's marks it too, so one clock
    // covers the whole pipe under both ends' TLS.
    activity: &Arc<relay::Activity>,
) -> Result<Response<Either<Full<Bytes>, http_body_util::StreamBody<hooks::BodyStream>>>> {
    let start = std::time::Instant::now();
    let cache: &dyn CacheStore = shared_cache.as_ref();
    let path = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    // Upgrades routinely carry their token in the query: log lines get this.
    let log_path = super::log_redact::redact_for_log(&path);

    // An upgrade is judged as GET everywhere below; one asking the upstream to
    // run another method is refused (the HTTP path does the same in forward.rs).
    if let Some(resp) = super::method_override::refuse(
        proxy_ctx,
        policy_host,
        &hyper::Method::GET,
        &path,
        req.headers(),
    ) {
        return Ok(resp);
    }
    if let Some(resp) =
        super::request_path::refuse(proxy_ctx, policy_host, &hyper::Method::GET, &path)
    {
        return Ok(resp);
    }

    let has_injections = rules.injects();

    // An access limit that allows nothing reaches nothing: refuse the upgrade outright
    // (the HTTP path does the same in forward.rs).
    if let Some(resp) = hooks::refuse_empty_scope(rules, proxy_ctx, policy_host, "GET", &path) {
        warn!(host = %policy_host, path = %log_path, "access limit allows nothing, WebSocket upgrade denied");
        return Ok(resp);
    }

    // Reachable-apps pre-check (DB-free, resolved at connect; see
    // forward.rs). Governs only identifiable app providers, so raw/LLM hosts are
    // never blocked. WebSocket upgrades are GET. Matches on `policy_host`
    // (pre-rewrite + port-stripped), NOT the port-bearing/rewritten `host`.
    if let Some(provider) =
        context::hooks::app_access().refused_provider(policy_host, &path, &rules.reachable_apps)
    {
        warn!(host = %policy_host, path = %log_path, provider = %provider, "WebSocket app unavailable to workspace — refusing request");
        return Ok(context::hooks::app_access().refusal(&provider, "GET", &path, policy_host));
    }

    // The first-match engine over `policy_rules` is authoritative. WebSocket
    // blocks emit no telemetry today, so the matched rule is not attributed here
    // (allow-attribution for ws is out of scope) — only the decision is consumed.
    let (decision, _matched) = policy_engine::evaluate(
        proxy_ctx,
        policy_host,
        "GET",
        &path,
        policy::ConditionBody::None,
        has_injections,
        policy::is_llm_host(host),
        rules.winning_connection_id.as_deref(),
        &inject::secret_ids_on_path(&rules.injection_rules, &path),
        cache,
        &rules.policy_rules_v2,
    )
    .await;

    match &decision {
        PolicyDecision::BlockedByDefaultPolicy => {
            warn!(host = %host, path = %log_path, "WebSocket BLOCKED by default deny policy");
            return Ok(response::blocked_by_default_policy(
                "GET",
                &path,
                host,
                proxy_ctx.session_id.as_deref(),
                proxy_ctx.workspace_id.as_deref(),
            ));
        }
        PolicyDecision::Blocked { rule_name } => {
            warn!(host = %host, path = %log_path, rule = %rule_name, "WebSocket BLOCKED by policy rule");
            return Ok(response::blocked_by_policy(
                "GET",
                &path,
                rule_name,
                proxy_ctx.session_id.as_deref(),
                proxy_ctx.workspace_id.as_deref(),
            ));
        }
        PolicyDecision::RateLimited {
            limit,
            window,
            retry_after_secs,
            ..
        } => {
            warn!(host = %host, path = %log_path, limit, window, "WebSocket RATE LIMITED");
            return Ok(response::rate_limited(*limit, window, *retry_after_secs));
        }
        PolicyDecision::ManualApproval { .. } => {
            warn!(host = %host, path = %log_path, "WebSocket blocked: manual approval not supported for WebSocket");
            return Ok(response::blocked_by_policy(
                "GET",
                &path,
                "Manual approval required",
                proxy_ctx.session_id.as_deref(),
                proxy_ctx.workspace_id.as_deref(),
            ));
        }
        PolicyDecision::Allow => {}
    }

    // Run the request scope check on the upgrade. An upgrade is a GET with
    // no body to inspect (folder-guarded traffic never arrives over
    // WebSocket).
    //
    // The usage meter is neither asked about nor told of an upgrade: a
    // WebSocket open is not metered.
    if let Some(resp) = hooks::pre_forward(
        rules,
        proxy_ctx,
        host,
        req.method().as_str(),
        &path,
        req.headers(),
        None,
    )
    .await
    {
        return Ok(resp);
    }

    let client_upgrade = hyper::upgrade::on(&mut req);

    let (parts, _body) = req.into_parts();
    let mut headers = hyper::HeaderMap::new();
    for (name, value) in parts.headers.iter() {
        if is_websocket_forwarded_header(name) {
            headers.append(name.clone(), value.clone());
        }
    }

    // The upgrade is allowed: mint any deferred credential now, exactly as the
    // HTTP path does. Without this a deferred connection would upgrade with no
    // credential at all and fail upstream — latent today (no token-scoped
    // provider serves WebSocket), load-bearing the moment one does.
    let injection_rules =
        match crate::forward::materialize_injections(rules, engine, cache, "GET", &path).await {
            Ok(rules) => rules,
            Err(resp) => return Ok(*resp),
        };

    let mut upstream_path = path.clone();
    let (injection_count, service_refs) =
        inject::apply_injections_tracked(&mut headers, &mut upstream_path, &injection_rules);

    // A stored AWS credential travels as the gateway's own headers, its secret
    // key included, until the HTTP lane signs the request with it. Nothing
    // signs an upgrade, so one that would carry it is refused before anything
    // is dialed: sent, the headers would hand the upstream the credential.
    if crate::forward::holds_internal_aws_header(&headers) {
        warn!(host = %policy_host, path = %log_path, "WebSocket upgrade would carry an AWS credential, and handshakes are never signed: refused");
        return Ok(response::websocket_signing_unsupported(policy_host));
    }

    // An unclaimed account's upgrade is judged as its requests are (the HTTP
    // path does the same in forward.rs), before anything is dialed.
    if let Some(resp) =
        super::unclaimed::refuse(proxy_ctx, policy_host, "GET", &path, injection_count, cache).await
    {
        return Ok(resp);
    }

    let hostname = common::util::strip_port(host);
    let port = host
        .split(':')
        .nth(1)
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(443);

    let upstream_io = match connect_upstream_tls(hostname, port, connector, activity).await {
        Ok(io) => io,
        Err(e) => {
            let Some(refusal) = super::egress::find_guard_refusal_anyhow(&e) else {
                let closed_during_handshake = crate::forward::peer_closed(e.as_ref());
                return Err(e.context(UpstreamUnreached {
                    closed_during_handshake,
                }));
            };
            if let Some(explained) = crate::forward::mismatch_for_timed_out_lookup(
                rules,
                proxy_ctx,
                policy_host,
                "GET",
                &path,
                start,
                &refusal,
            ) {
                return Ok(explained);
            }
            if let super::egress::GuardRefusal::NotAllowed(_) = refusal {
                warn!(host = %hostname, "egress guard: refused non-public WebSocket destination");
            }
            hooks::record_destination_refused(proxy_ctx, host, "GET", &path, &refusal);
            return Ok(response::guard_refusal(&refusal));
        }
    };

    let (mut sender, conn) = http1::Builder::new()
        .handshake(upstream_io)
        .await
        .context("WebSocket: upstream HTTP handshake")?;

    tokio::spawn(async move {
        if let Err(e) = conn.with_upgrades().await {
            warn!(error = %e, "WebSocket: upstream connection driver error");
        }
    });

    let mut upstream_req = Request::builder()
        .method("GET")
        .uri(&upstream_path)
        .body(http_body_util::Empty::<Bytes>::new())
        .context("building upstream WebSocket request")?;

    let host_header = if port == 443 { hostname } else { host };
    upstream_req.headers_mut().insert(
        "host",
        HeaderValue::from_str(host_header).unwrap_or(HeaderValue::from_static("localhost")),
    );
    for (name, value) in headers.iter() {
        upstream_req
            .headers_mut()
            .append(name.clone(), value.clone());
    }

    let upstream_resp = sender
        .send_request(upstream_req)
        .await
        .context("WebSocket: sending upgrade request to upstream")?;

    if upstream_resp.status() != StatusCode::SWITCHING_PROTOCOLS {
        warn!(
            host = %host,
            status = %upstream_resp.status().as_u16(),
            "WebSocket: upstream rejected upgrade"
        );
        let status = upstream_resp.status();
        // The request log has no row for an upgrade that did not open. The
        // build's observer is still told how it ended.
        if let Some(meta) = upgrade_meta(
            proxy_ctx,
            host,
            &path,
            rules,
            injection_count,
            status.as_u16(),
            start,
        ) {
            telemetry::observer::observer().requests(&[meta.into_event()]);
        }
        let body = format!(
            "WebSocket upgrade rejected by upstream ({})",
            status.as_u16()
        );
        let mut resp = Response::new(Either::Left(Full::new(Bytes::from(body))));
        *resp.status_mut() = status;
        return Ok(resp);
    }

    let resp_headers = upstream_resp.headers().clone();

    let upstream_upgraded = hyper::upgrade::on(upstream_resp)
        .await
        .context("WebSocket: extracting upstream upgraded IO")?;

    let mut client_resp = Response::new(Either::Left(Full::new(Bytes::new())));
    *client_resp.status_mut() = StatusCode::SWITCHING_PROTOCOLS;

    for name_str in WEBSOCKET_RESPONSE_HEADERS {
        if let Ok(name) = HeaderName::from_bytes(name_str.as_bytes()) {
            if let Some(value) = resp_headers.get(&name) {
                client_resp.headers_mut().insert(name, value.clone());
            }
        }
    }

    emit_telemetry(
        proxy_ctx,
        host,
        &path,
        rules,
        injection_count,
        service_refs,
        start,
    );

    let host_owned = host.to_string();
    // The socket does not outlive its session. The handshake carried the
    // session's credential, and frames are not requests: nothing would ask
    // again. So the session is watched for as long as the socket is open
    // ([`crate::connect::open_connection_stopped`]: one watch a session,
    // which reads when the vault is flushed, at the session's end date and
    // once a minute).
    //
    // Nor does it outlive what it was let through with: when its vault
    // changes, and once a minute, the upgrade is decided again as a new one
    // would be ([`crate::connect::open_call_no_longer_allowed`]), with the
    // services it carries.
    let open_call = crate::connect::OpenCall {
        proxy_ctx: Arc::clone(proxy_ctx),
        policy_host: policy_host.to_string(),
        path: path.clone(),
        has_injections,
        is_llm_host: policy::is_llm_host(host),
        winning_connection_id: rules.winning_connection_id.clone(),
        injected_secret_ids: inject::secret_ids_on_path(&rules.injection_rules, &path),
        access_limit: rules.access_limit.clone(),
        host: host.to_string(),
        headers: headers.clone(),
    };
    let (check_engine, check_cache) = (Arc::clone(engine), Arc::clone(shared_cache));
    let activity = Arc::clone(activity);
    let watched = match (
        &proxy_ctx.organization_id,
        &proxy_ctx.workspace_id,
        &proxy_ctx.session_id,
    ) {
        (Some(organization_id), Some(vault_id), Some(session_id)) => Some((
            engine.pool.clone(),
            organization_id.clone(),
            vault_id.clone(),
            session_id.clone(),
        )),
        _ => None,
    };
    tokio::spawn(async move {
        match client_upgrade.await {
            Ok(client_io) => {
                let mut client = TokioIo::new(client_io);
                let mut upstream = TokioIo::new(upstream_upgraded);
                let meter = relay::Meter::default();

                let stopped = async {
                    match &watched {
                        Some((pool, organization_id, vault_id, session_id)) => {
                            crate::connect::open_connection_stopped(
                                pool,
                                organization_id,
                                vault_id,
                                session_id,
                            )
                            .await
                        }
                        None => std::future::pending().await,
                    }
                };
                let no_longer_allowed = crate::connect::open_call_no_longer_allowed(
                    check_engine,
                    check_cache,
                    open_call,
                );
                let ended = tokio::select! {
                    outcome = relay::relay(&mut client, &mut upstream, relay::IDLE_TIMEOUT, &activity, &meter) => Ok(outcome),
                    why = stopped => Err(Closed::Session(why)),
                    () = no_longer_allowed => Err(Closed::NoLongerAllowed),
                };
                match ended {
                    Ok(Ok(())) => {
                        info!(
                            host = %host_owned,
                            client_to_server = meter.to_server(),
                            server_to_client = meter.to_client(),
                            "WebSocket closed"
                        );
                    }
                    Ok(Err(e)) => {
                        info!(host = %host_owned, error = %e, "WebSocket pipe ended");
                    }
                    Err(why) => {
                        let code = close_reason(why);
                        match why {
                            Closed::Session(_) => warn!(
                                host = %host_owned,
                                reason = code,
                                client_to_server = meter.to_server(),
                                server_to_client = meter.to_client(),
                                "WebSocket closed: its session stopped"
                            ),
                            Closed::NoLongerAllowed => warn!(
                                host = %host_owned,
                                reason = code,
                                client_to_server = meter.to_server(),
                                server_to_client = meter.to_client(),
                                "WebSocket closed: its services are no longer allowed"
                            ),
                        }
                        close_stopped(client, upstream, code).await;
                    }
                }
            }
            Err(e) => {
                warn!(host = %host_owned, error = %e, "WebSocket: client upgrade failed");
            }
        }
    });

    Ok(client_resp)
}

/// Why the gateway closed an open socket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Closed {
    /// Its session is over or paused.
    Session(crate::connect::Stopped),
    /// A new upgrade would no longer be let through with the services it
    /// carries.
    NoLongerAllowed,
}

/// The word a socket the gateway closed carries as its reason. For its
/// session, the code a request in an open connection is answered with for
/// the same reason.
fn close_reason(why: Closed) -> &'static str {
    match why {
        Closed::Session(crate::connect::Stopped::Over) => response::ERROR_SESSION_OVER,
        Closed::Session(crate::connect::Stopped::Paused) => response::ERROR_SESSION_PAUSED,
        Closed::NoLongerAllowed => response::ERROR_SERVICE_NO_LONGER_ALLOWED,
    }
}

/// How long closing a socket the gateway stops may take, both ends
/// together. A peer that has stopped reading would otherwise hold the task
/// and its two sockets for ever.
const CLOSE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Close a socket the gateway stops: its session stopped, or its services
/// are no longer allowed. The upstream is shut, and the client is sent the
/// close frame and shut, both at once: neither waits on the other, since a
/// session may open a socket to a host of its own choosing and that host
/// may never read. All of it is best effort inside one time limit. Both
/// ends are owned here and dropped on return, which closes whatever the
/// limit cut short.
async fn close_stopped<C, U>(mut client: C, mut upstream: U, code: &str)
where
    C: tokio::io::AsyncWrite + Unpin,
    U: tokio::io::AsyncWrite + Unpin,
{
    let frame = close_frame(code);
    let _ = tokio::time::timeout(CLOSE_TIMEOUT, async {
        tokio::join!(
            async {
                let _ = upstream.shutdown().await;
            },
            async {
                let _ = client.write_all(&frame).await;
                let _ = client.shutdown().await;
            },
        );
    })
    .await;
}

/// A WebSocket close frame from the server side: status 1008 (policy
/// violation, the code for "this endpoint ends the connection by its own
/// rule") and `reason` as its text. Unmasked, as a server's frames are.
///
/// The relay moves bytes, not frames, so this lands on a frame boundary only
/// when the upstream's last frame went out whole. A client that was in the
/// middle of one reads a broken frame and then the close of the connection,
/// which ends the socket all the same.
fn close_frame(reason: &str) -> Vec<u8> {
    const FIN_CLOSE: u8 = 0x88;
    const POLICY_VIOLATION: u16 = 1008;
    // A control frame's payload is at most 125 bytes: the status and a
    // reason cut to fit. The reasons there are take 25 at most.
    let reason = &reason.as_bytes()[..reason.len().min(123)];
    let mut frame = Vec::with_capacity(4 + reason.len());
    frame.push(FIN_CLOSE);
    // 2..=125, so the cast cannot truncate and the mask bit stays clear.
    frame.push((2 + reason.len()) as u8);
    frame.extend_from_slice(&POLICY_VIOLATION.to_be_bytes());
    frame.extend_from_slice(reason);
    frame
}

/// Typed error context for an upgrade that never reached its upstream: the
/// dial failed, or the TLS handshake did not finish. The tunnel lane answers
/// it as it answers an HTTP request that never arrived.
#[derive(Debug)]
pub(crate) struct UpstreamUnreached {
    /// The upstream took the connection, then reset or closed it during the
    /// TLS handshake.
    pub(crate) closed_during_handshake: bool,
}

impl std::fmt::Display for UpstreamUnreached {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("WebSocket: connecting to upstream")
    }
}

impl std::error::Error for UpstreamUnreached {}

/// Dial the upstream over TLS with the connection's resolved configuration.
///
/// The config is built once at startup and handed down, so this neither
/// rebuilds a root store per upgrade nor decides for itself what to trust —
/// deciding for itself is how this leg came to ignore the operator's
/// skip-verify settings while the HTTP leg honored them.
async fn connect_upstream_tls(
    hostname: &str,
    port: u16,
    connector: &TlsConnector,
    activity: &Arc<relay::Activity>,
) -> Result<TokioIo<tokio_rustls::client::TlsStream<relay::Watched<TcpStream>>>> {
    // Guarded dial: resolves, drops non-public addresses, connects to a
    // checked one — never `TcpStream::connect((host, port))` directly.
    let tcp = super::egress::connect_tcp(hostname, port)
        .await
        .context("TCP connect to upstream")?;

    let server_name = rustls::pki_types::ServerName::try_from(hostname.to_string())
        .context("invalid server name")?;

    let tls_stream = connector
        .connect(server_name, relay::Watched::new(tcp, Arc::clone(activity)))
        .await
        .context("TLS handshake with upstream")?;

    Ok(TokioIo::new(tls_stream))
}

fn emit_telemetry(
    proxy_ctx: &ProxyContext,
    host: &str,
    path: &str,
    rules: &ResolvedRules,
    injection_count: usize,
    service_refs: Vec<common::service_ref::ServiceRef>,
    start: std::time::Instant,
) {
    let log_path = super::log_redact::redact_for_log(path);
    info!(
        method = "WEBSOCKET",
        host = %host,
        path = %log_path,
        injections_applied = injection_count,
        latency_ms = start.elapsed().as_millis() as u32,
        "WebSocket upgrade"
    );

    // A completed upgrade is logged as a 101 with the injections the
    // handshake carried.
    let Some(mut meta) = upgrade_meta(proxy_ctx, host, path, rules, injection_count, 101, start)
    else {
        return;
    };
    meta.service_refs = service_refs;
    telemetry::on_request(meta.into_event());
}

/// What telemetry is told of an upgrade the upstream answered with `status`.
fn upgrade_meta(
    proxy_ctx: &ProxyContext,
    host: &str,
    path: &str,
    rules: &ResolvedRules,
    injection_count: usize,
    status: u16,
    start: std::time::Instant,
) -> Option<hooks::RequestMeta> {
    let latency_ms = start.elapsed().as_millis() as u32;
    let mut meta = hooks::request_meta(proxy_ctx, host, "WEBSOCKET", path, status, latency_ms)?;
    meta.injection_count = injection_count as u16;
    meta.injected = injection_count > 0;
    hooks::attribute_to_connection(&mut meta, rules, injection_count);
    Some(meta)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A writer that takes bytes and never finishes shutting: a TLS peer
    /// that stopped reading with its buffer full.
    struct NeverShuts(tokio::io::DuplexStream);

    impl tokio::io::AsyncWrite for NeverShuts {
        fn poll_write(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
            buf: &[u8],
        ) -> std::task::Poll<std::io::Result<usize>> {
            std::pin::Pin::new(&mut self.0).poll_write(cx, buf)
        }
        fn poll_flush(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::pin::Pin::new(&mut self.0).poll_flush(cx)
        }
        fn poll_shutdown(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Pending
        }
    }

    /// Neither end reads: the close still returns inside its limit, and
    /// both far sides then see their end, because both ends were dropped.
    /// The outer limit turns a close that hangs into a failure.
    #[tokio::test(start_paused = true)]
    async fn closing_a_stopped_socket_is_bounded_when_neither_end_reads() {
        use tokio::io::AsyncReadExt;
        // One byte of room: the close frame cannot be written whole.
        let (client, mut client_far) = tokio::io::duplex(1);
        let (upstream, mut upstream_far) = tokio::io::duplex(1);
        let started = tokio::time::Instant::now();
        tokio::time::timeout(
            CLOSE_TIMEOUT * 10,
            close_stopped(client, NeverShuts(upstream), "session_over"),
        )
        .await
        .expect("the close returns");
        assert_eq!(started.elapsed(), CLOSE_TIMEOUT);

        let mut rest = Vec::new();
        upstream_far.read_to_end(&mut rest).await.expect("its end");
        assert!(rest.is_empty(), "nothing is written to the upstream");
        client_far.read_to_end(&mut rest).await.expect("its end");
        assert_eq!(rest, [0x88], "only what fitted before the limit");
    }

    /// An upstream that never shuts does not keep the client waiting: the
    /// client has its whole close frame and its end at once.
    #[tokio::test(start_paused = true)]
    async fn a_stuck_upstream_does_not_delay_telling_the_client() {
        use tokio::io::AsyncReadExt;
        let (client, mut client_far) = tokio::io::duplex(1024);
        let (upstream, _upstream_far) = tokio::io::duplex(1);
        let closing = tokio::spawn(close_stopped(
            client,
            NeverShuts(upstream),
            "session_paused",
        ));
        let expected = close_frame("session_paused");
        let mut got = vec![0u8; expected.len()];
        let started = tokio::time::Instant::now();
        client_far.read_exact(&mut got).await.expect("the frame");
        assert_eq!(got, expected);
        assert_eq!(started.elapsed(), std::time::Duration::ZERO);
        closing.await.expect("the close returns");
    }

    /// Both ends well: the close takes no time and each side sees its end.
    #[tokio::test(start_paused = true)]
    async fn closing_a_stopped_socket_tells_the_client_and_ends_both_sides() {
        use tokio::io::AsyncReadExt;
        let (client, mut client_far) = tokio::io::duplex(1024);
        let (upstream, mut upstream_far) = tokio::io::duplex(1024);
        let started = tokio::time::Instant::now();
        close_stopped(client, upstream, "session_over").await;
        assert_eq!(started.elapsed(), std::time::Duration::ZERO);
        let mut got = Vec::new();
        client_far.read_to_end(&mut got).await.expect("its end");
        assert_eq!(got, close_frame("session_over"));
        got.clear();
        upstream_far.read_to_end(&mut got).await.expect("its end");
        assert!(got.is_empty());
    }

    /// The close a socket the gateway stops gets: one whole frame, FIN and
    /// the close opcode, unmasked, 1008, and the code as its reason.
    #[test]
    fn a_socket_the_gateway_stops_is_closed_with_1008_and_the_code() {
        for (why, code) in [
            (
                Closed::Session(crate::connect::Stopped::Over),
                "session_over",
            ),
            (
                Closed::Session(crate::connect::Stopped::Paused),
                "session_paused",
            ),
            (Closed::NoLongerAllowed, "service_no_longer_allowed"),
        ] {
            let frame = close_frame(close_reason(why));
            assert_eq!(frame[0], 0x88);
            assert_eq!(usize::from(frame[1]), 2 + code.len());
            assert_eq!(frame[1] & 0x80, 0, "a server's frame is not masked");
            assert_eq!(u16::from_be_bytes([frame[2], frame[3]]), 1008);
            assert_eq!(&frame[4..], code.as_bytes());
        }
        // A reason too long for a control frame is cut, never sent long.
        let long = close_frame(&"x".repeat(500));
        assert_eq!(long.len(), 2 + 125);
        assert_eq!(long[1], 125);
    }

    use crate::forward::tests::{
        assert_names_the_bound_host, aws_credential_rules, closed_port, get_in_memory,
        host_mismatch_rules, permissive_rules, upstream_closing_in_the_handshake, within_the_limit,
        Answer, AWS_CANARY,
    };

    /// This lane's own dial reports the peer cutting the TLS handshake in a
    /// way the shared rule reads, and a refused dial in a way it does not.
    #[tokio::test]
    async fn an_upstream_that_closes_in_the_tls_handshake_is_told_from_a_refused_dial() {
        ca::install_crypto_provider();
        let connector = TlsConnector::from(std::sync::Arc::new(
            rustls::ClientConfig::builder()
                .with_root_certificates(rustls::RootCertStore::empty())
                .with_no_client_auth(),
        ));
        let peer_closed = |upstream: std::net::SocketAddr| {
            let connector = connector.clone();
            async move {
                let Err(error) =
                    connect_upstream_tls("127.0.0.1", upstream.port(), &connector, &Arc::default())
                        .await
                else {
                    panic!("connected to an upstream that never finishes a handshake");
                };
                crate::forward::peer_closed(error.as_ref())
            }
        };

        for with_the_hello_unread in [false, true] {
            assert!(peer_closed(upstream_closing_in_the_handshake(with_the_hello_unread)).await);
        }
        assert!(!peer_closed(closed_port()).await);
    }

    /// The upstream's bytes are seen under its TLS: the dial marks the clock
    /// the relay will ask, from its handshake on.
    #[tokio::test]
    async fn the_upstream_dial_marks_the_clock_of_its_pipe() {
        ca::install_crypto_provider();
        let dir = std::env::temp_dir().join(format!("onecli-ws-{}", uuid::Uuid::new_v4()));
        let authority = ca::CertificateAuthority::load_or_generate(&dir)
            .await
            .expect("CA");
        std::fs::remove_dir_all(dir).expect("remove temp dir");
        let mut roots = rustls::RootCertStore::empty();
        roots
            .add(
                rustls::pki_types::pem::PemObject::from_pem_slice(
                    authority.ca_cert_pem().as_bytes(),
                )
                .expect("PEM"),
            )
            .expect("root");
        let connector = TlsConnector::from(Arc::new(
            rustls::ClientConfig::builder()
                .with_root_certificates(roots)
                .with_no_client_auth(),
        ));
        let acceptor = tokio_rustls::TlsAcceptor::from(
            authority.server_config_for_host("localhost").expect("leaf"),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("local addr").port();

        const QUIET: std::time::Duration = std::time::Duration::from_millis(20);
        let made = tokio::time::Instant::now();
        let activity = Arc::new(relay::Activity::default());
        tokio::time::sleep(QUIET).await;
        let (upstream, _peer) = tokio::join!(
            connect_upstream_tls("localhost", port, &connector, &activity),
            async {
                let (tcp, _) = listener.accept().await.expect("accept");
                acceptor.accept(tcp).await.expect("handshake")
            }
        );
        let _upstream = upstream.expect("connected");
        let idle_for = activity.idle_for();
        assert!(
            idle_for + QUIET <= made.elapsed(),
            "never marked: {idle_for:?}"
        );
    }

    /// Serve one upgrade through the real `handle_websocket`, addressed to
    /// `host`. Returns the address a client should call.
    async fn gateway_serving_one_upgrade_to(host: &'static str) -> std::net::SocketAddr {
        ca::install_crypto_provider();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind gateway");
        let gateway_addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept client");
            let io = TokioIo::new(stream);
            let service = hyper::service::service_fn(move |req: Request<Incoming>| async move {
                let cache = cache::in_memory();
                let engine = std::sync::Arc::new(crate::connect::PolicyEngine::test_stub());
                // A whole identity: an upgrade with a missing part is blocked
                // before any dial, and this test is about the dial.
                let proxy_ctx = std::sync::Arc::new(ProxyContext {
                    workspace_id: Some("ws_1".into()),
                    organization_id: Some("org_1".into()),
                    session_id: Some("session_1".into()),
                    session_name: None,
                    session_token: "test-token".to_string(),
                    unclaimed_until_ms: None,
                });
                // Never reached: the lookup is refused before any handshake.
                let connector = TlsConnector::from(std::sync::Arc::new(
                    rustls::ClientConfig::builder()
                        .with_root_certificates(rustls::RootCertStore::empty())
                        .with_no_client_auth(),
                ));
                handle_websocket(
                    req,
                    host,
                    host,
                    &permissive_rules(),
                    &cache,
                    &engine,
                    &proxy_ctx,
                    &connector,
                    &Arc::default(),
                )
                .await
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, service)
                .await;
        });
        gateway_addr
    }

    /// This lane's own dial: a resolver that never answers refuses the
    /// upgrade with the lookup's 504 rather than waiting on the resolver
    /// (this lane has no dial bound of its own).
    ///
    /// Real time, so it waits the limit out. No network: the name's lookup is
    /// replaced before the resolver is asked.
    #[tokio::test]
    async fn a_lookup_that_never_answers_refuses_the_upgrade_with_a_504() {
        let limit = crate::egress::LOOKUP_TIMEOUT;
        let gateway = gateway_serving_one_upgrade_to(crate::egress::NEVER_ANSWERS).await;

        let started = std::time::Instant::now();
        let response = tokio::time::timeout(
            limit * 3,
            reqwest::Client::new()
                .get(format!("http://{gateway}/socket?token=abc"))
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
        let body: serde_json::Value = response.json().await.expect("JSON body");
        assert_eq!(body["error"], "destination_lookup_timeout");
        assert_eq!(body["host"], crate::egress::NEVER_ANSWERS);
        let rendered = body.to_string();
        for leak in ["/socket", "token", "abc"] {
            assert!(
                !rendered.contains(leak),
                "the body names the host only, found {leak:?}: {rendered}",
            );
        }
    }

    /// The same dial for a host no connection is bound to: the agent is told
    /// the bound host, as it is on the HTTP path, in place of the lookup's
    /// 504.
    ///
    /// Over an in-memory pipe with the clock paused: the limit passes without
    /// a real wait. No network: the name's lookup is replaced before the
    /// resolver is asked.
    #[tokio::test(start_paused = true)]
    async fn a_lookup_timeout_on_a_mismatched_host_names_the_bound_host() {
        let host = crate::egress::NEVER_ANSWERS;
        let path = "/services/data/v60.0/sobjects/Opportunity";

        let asked = tokio::time::Instant::now();
        let answer = within_the_limit(upgrade_in_memory(host, host_mismatch_rules, path)).await;

        assert_eq!(asked.elapsed(), crate::egress::LOOKUP_TIMEOUT);
        assert_names_the_bound_host(&answer, host, path);
    }

    /// One upgrade for `path` through the real `handle_websocket`, addressed
    /// to `host` with `rules`, over an in-memory pipe.
    async fn upgrade_in_memory(
        host: &'static str,
        rules: fn() -> ResolvedRules,
        path: &str,
    ) -> Answer {
        ca::install_crypto_provider();
        let (client_io, gateway_io) = tokio::io::duplex(64 * 1024);
        tokio::spawn(async move {
            let service = hyper::service::service_fn(move |req: Request<Incoming>| async move {
                let cache = cache::in_memory();
                let engine = std::sync::Arc::new(crate::connect::PolicyEngine::test_stub());
                let proxy_ctx = std::sync::Arc::new(ProxyContext {
                    workspace_id: Some("ws_1".into()),
                    organization_id: Some("org_1".into()),
                    session_id: Some("session_1".into()),
                    session_name: None,
                    session_token: "test-token".to_string(),
                    unclaimed_until_ms: None,
                });
                // Never reached: each test's upgrade is answered before any
                // handshake.
                let connector = TlsConnector::from(std::sync::Arc::new(
                    rustls::ClientConfig::builder()
                        .with_root_certificates(rustls::RootCertStore::empty())
                        .with_no_client_auth(),
                ));
                handle_websocket(
                    req,
                    host,
                    host,
                    &rules(),
                    &cache,
                    &engine,
                    &proxy_ctx,
                    &connector,
                    &Arc::default(),
                )
                .await
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(gateway_io), service)
                .await;
        });
        get_in_memory(client_io, host, path).await
    }

    /// An upgrade that would carry a stored AWS credential, a key or a role,
    /// is refused before anything is dialed: nothing signs a handshake, and
    /// sent as it is it would hand the upstream the gateway's own AWS
    /// headers, secret key included.
    ///
    /// To a host whose lookup never answers, with the clock paused: a dial
    /// would wait the lookup's limit out, so an answer that took no time came
    /// before any dial.
    #[tokio::test(start_paused = true)]
    async fn an_upgrade_that_would_carry_an_aws_credential_is_refused_before_any_dial() {
        let host = crate::egress::NEVER_ANSWERS;
        let cases: [fn() -> ResolvedRules; 2] = [
            || aws_credential_rules("aws", None),
            || aws_credential_rules("aws-role", None),
        ];
        for rules in cases {
            let asked = tokio::time::Instant::now();
            let (status, headers, body) = upgrade_in_memory(host, rules, "/socket?token=abc").await;

            assert_eq!(asked.elapsed(), std::time::Duration::ZERO, "dialed first");
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert_eq!(headers[response::DECISION_HEADER], "blocked");
            assert_eq!(headers["x-should-retry"], "false");
            assert_eq!(body["error"], response::ERROR_WEBSOCKET_SIGNING_UNSUPPORTED);
            assert_eq!(body["host"], host);
            let rendered = body.to_string();
            for leak in [AWS_CANARY, "/socket", "token", "abc"] {
                assert!(
                    !rendered.contains(leak),
                    "the body names the host only, found {leak:?}: {rendered}",
                );
            }
        }
    }

    #[test]
    fn websocket_header_preserved() {
        let name = HeaderName::from_static("sec-websocket-key");
        assert!(is_websocket_forwarded_header(&name));

        let name = HeaderName::from_static("upgrade");
        assert!(is_websocket_forwarded_header(&name));

        let name = HeaderName::from_static("connection");
        assert!(is_websocket_forwarded_header(&name));

        let name = HeaderName::from_static("origin");
        assert!(is_websocket_forwarded_header(&name));
    }

    #[test]
    fn dangerous_headers_stripped() {
        let name = HeaderName::from_static("proxy-authorization");
        assert!(!is_websocket_forwarded_header(&name));

        let name = HeaderName::from_static("host");
        assert!(!is_websocket_forwarded_header(&name));

        let name = HeaderName::from_static("transfer-encoding");
        assert!(!is_websocket_forwarded_header(&name));

        for name in approval::BATCH_HEADERS {
            assert!(
                !is_websocket_forwarded_header(&HeaderName::from_static(name)),
                "{name} must never reach the upstream API"
            );
        }
    }

    /// Every header an AWS signer reads is one the agent cannot send on this
    /// lane either, as on the HTTP lane.
    #[test]
    fn the_internal_aws_headers_are_stripped() {
        for provider in ["aws", "aws-role"] {
            for header in apps::credential_headers(provider) {
                assert!(
                    !is_websocket_forwarded_header(&HeaderName::from_static(header.header_name)),
                    "{} must never reach the upstream",
                    header.header_name
                );
            }
        }
    }

    #[test]
    fn regular_headers_forwarded() {
        let name = HeaderName::from_static("authorization");
        assert!(is_websocket_forwarded_header(&name));

        let name = HeaderName::from_static("x-custom-header");
        assert!(is_websocket_forwarded_header(&name));

        let name = HeaderName::from_static("accept");
        assert!(is_websocket_forwarded_header(&name));
    }
}

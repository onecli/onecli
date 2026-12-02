//! WebSocket proxy: detect upgrade requests, inject credentials into the
//! handshake, connect to the upstream server, and pipe frames bidirectionally.
//!
//! This module runs alongside [`super::forward`] inside the MITM HTTP/1.1
//! service. When a WebSocket upgrade is detected, the request is routed here
//! instead of the normal reqwest-based forwarding path.

use anyhow::{Context, Result};
use http_body_util::{Either, Full};
use hyper::body::{Bytes, Incoming};
use hyper::client::conn::http1;
use hyper::header::{HeaderName, HeaderValue};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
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

fn is_websocket_forwarded_header(name: &HeaderName) -> bool {
    let s = name.as_str();
    if s == "host" || s == "content-length" || s == crate::connect::CONNECTION_ID_HEADER {
        return false;
    }
    // The agent's batch-grouping headers never leave the gateway.
    if approval::BATCH_HEADERS.contains(&s) {
        return false;
    }
    if WEBSOCKET_HANDSHAKE_HEADERS.contains(&s) {
        return true;
    }
    const NON_WS_HOP_BY_HOP: &[&str] = &[
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailers",
        "transfer-encoding",
    ];
    !NON_WS_HOP_BY_HOP.contains(&s)
}

// 8/7: this leg needs the same request context `forward_request` does, plus the
// upstream connector resolved at CONNECT. `expect` rather than `allow` so the
// attribute is removed by CI the day a refactor drops the count back under.
#[expect(clippy::too_many_arguments)]
pub async fn handle_websocket(
    mut req: Request<Incoming>,
    host: &str,
    // The original, pre-rewrite host the policy rules match against (the effective
    // `host` may be app-rewritten) — mirrors `forward_request`'s `policy_host`.
    policy_host: &str,
    rules: &ResolvedRules,
    cache: &dyn CacheStore,
    engine: &crate::connect::PolicyEngine,
    proxy_ctx: &ProxyContext,
    // Resolved at CONNECT time against the operator's skip-verify configuration,
    // so this leg trusts exactly what the HTTP leg trusts.
    connector: &TlsConnector,
) -> Result<Response<Either<Full<Bytes>, http_body_util::StreamBody<hooks::BodyStream>>>> {
    let start = std::time::Instant::now();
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
                proxy_ctx.agent_id.as_deref(),
                proxy_ctx.workspace_id.as_deref(),
            ));
        }
        PolicyDecision::Blocked { rule_name } => {
            warn!(host = %host, path = %log_path, rule = %rule_name, "WebSocket BLOCKED by policy rule");
            return Ok(response::blocked_by_policy(
                "GET",
                &path,
                rule_name,
                proxy_ctx.agent_id.as_deref(),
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
                proxy_ctx.agent_id.as_deref(),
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
    let (injection_count, item_refs) =
        inject::apply_injections_tracked(&mut headers, &mut upstream_path, &injection_rules);

    let hostname = common::util::strip_port(host);
    let port = host
        .split(':')
        .nth(1)
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(443);

    let upstream_io = match connect_upstream_tls(hostname, port, connector).await {
        Ok(io) => io,
        Err(e) => {
            let Some(refusal) = super::egress::find_guard_refusal_anyhow(&e) else {
                return Err(e.context("WebSocket: connecting to upstream"));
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
        item_refs,
        start,
    );

    let host_owned = host.to_string();
    tokio::spawn(async move {
        match client_upgrade.await {
            Ok(client_io) => {
                let mut client = TokioIo::new(client_io);
                let mut upstream = TokioIo::new(upstream_upgraded);
                let meter = relay::Meter::default();

                match relay::relay(&mut client, &mut upstream, relay::IDLE_TIMEOUT, &meter).await {
                    Ok(()) => {
                        info!(
                            host = %host_owned,
                            client_to_server = meter.to_server(),
                            server_to_client = meter.to_client(),
                            "WebSocket closed"
                        );
                    }
                    Err(e) => {
                        info!(host = %host_owned, error = %e, "WebSocket pipe ended");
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
) -> Result<TokioIo<tokio_rustls::client::TlsStream<TcpStream>>> {
    // Guarded dial: resolves, drops non-public addresses, connects to a
    // checked one — never `TcpStream::connect((host, port))` directly.
    let tcp = super::egress::connect_tcp(hostname, port)
        .await
        .context("TCP connect to upstream")?;

    let server_name = rustls::pki_types::ServerName::try_from(hostname.to_string())
        .context("invalid server name")?;

    let tls_stream = connector
        .connect(server_name, tcp)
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
    item_refs: Vec<common::item_ref::ItemRef>,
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
    let Some(mut meta) = hooks::request_meta(
        proxy_ctx,
        host,
        "WEBSOCKET",
        path,
        101,
        start.elapsed().as_millis() as u32,
    ) else {
        return;
    };
    meta.injection_count = injection_count as u16;
    meta.injected = injection_count > 0;
    meta.item_refs = item_refs;
    hooks::attribute_to_connection(&mut meta, rules, injection_count);
    telemetry::on_request(meta.into_event());
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::forward::tests::{
        assert_names_the_bound_host, get_in_memory, host_mismatch_rules, permissive_rules,
        within_the_limit,
    };

    /// Serve one upgrade through the real `handle_websocket`, addressed to
    /// `host`. Returns the address a client should call.
    async fn gateway_serving_one_upgrade_to(host: &'static str) -> std::net::SocketAddr {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind gateway");
        let gateway_addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept client");
            let io = TokioIo::new(stream);
            let service = hyper::service::service_fn(move |req: Request<Incoming>| async move {
                let cache = cache::in_memory();
                let engine = crate::connect::PolicyEngine::test_stub();
                // A whole identity: an upgrade with a missing part is blocked
                // before any dial, and this test is about the dial.
                let proxy_ctx = ProxyContext {
                    workspace_id: Some("ws_1".into()),
                    organization_id: Some("org_1".into()),
                    agent_id: Some("agent_1".into()),
                    agent_name: None,
                    agent_identifier: None,
                    agent_token: "test-token".to_string(),
                    vault_id: None,
                };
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
                    &*cache,
                    &engine,
                    &proxy_ctx,
                    &connector,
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
        let _ = rustls::crypto::ring::default_provider().install_default();
        let host = crate::egress::NEVER_ANSWERS;
        let path = "/services/data/v60.0/sobjects/Opportunity";
        let (client_io, gateway_io) = tokio::io::duplex(64 * 1024);
        tokio::spawn(async move {
            let service = hyper::service::service_fn(move |req: Request<Incoming>| async move {
                let cache = cache::in_memory();
                let engine = crate::connect::PolicyEngine::test_stub();
                let proxy_ctx = ProxyContext {
                    workspace_id: Some("ws_1".into()),
                    organization_id: Some("org_1".into()),
                    agent_id: Some("agent_1".into()),
                    agent_name: None,
                    agent_identifier: None,
                    agent_token: "test-token".to_string(),
                    vault_id: None,
                };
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
                    &host_mismatch_rules(),
                    &*cache,
                    &engine,
                    &proxy_ctx,
                    &connector,
                )
                .await
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(gateway_io), service)
                .await;
        });

        let asked = tokio::time::Instant::now();
        let answer = within_the_limit(get_in_memory(client_io, host, path)).await;

        assert_eq!(asked.elapsed(), crate::egress::LOOKUP_TIMEOUT);
        assert_names_the_bound_host(&answer, host, path);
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

//! The open lane: a CONNECT the gateway relays instead of terminating.
//!
//! Selected by the proxy username `open` ([`inject::OPEN_LANE_USER`]) on an
//! otherwise ordinary tokened CONNECT. The MITM lane cannot carry a browser
//! session: terminating TLS makes the origin see rustls and HTTP/1.1 under a
//! Chrome User-Agent, which bot defences (Cloudflare's challenge, TLS
//! fingerprinting) refuse, and a browser without the gateway CA refuses the
//! minted certificate anyway. This lane hands the origin the client's own TLS,
//! so the client is whatever it says it is.
//!
//! What it gives up is per-request visibility. What it keeps:
//!
//! - **the token**: no token, no tunnel, the same 407 as every CONNECT;
//! - **the claim**: an account no person has claimed yet opens no tunnel
//!   ([`super::unclaimed`]), since a tunnel carries no credential of its own;
//! - **host-level policy**: a block rule, an approval requirement, a rate
//!   limit or an app the agent cannot reach on the host refuses the CONNECT
//!   (there is no later request to hold or answer, so approval is a refusal);
//! - **the destination guard**: the host is resolved and judged *before* the
//!   200, so a private address is a 403 and never a dial;
//! - **one audit row per tunnel**, with its byte counts, written when it
//!   closes ([`RequestDecision::Tunneled`]).
//!
//! What it never does is inject: nothing on this lane can reach a credential,
//! which is why sending the username costs nothing and gains nothing beyond
//! the relay. A client that wants a credential needs the MITM lane.
//!
//! Two things this lane does not judge, by the same law as the MITM lane.
//! The deny-by-default posture gates only credentialed traffic
//! (`enforce_deny`), and a tunnel injects nothing, so it is never
//! deny-defaulted, exactly as an un-injected MITM request is not. And the
//! per-request guards (the request scope, the call limit)
//! govern credentialed requests; with none here they have nothing to govern.

use std::time::Duration;

use hyper::{Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tracing::{info, warn};

use cache::CacheStore;
use policy::PolicyDecision;
use telemetry::core::RequestDecision;

use super::egress;
use super::hooks::{self, ForwardResponseBody};
use super::relay;
use super::response;
use context::ProxyContext;

/// The method a tunnel's rows and log lines carry. CONNECT is the one
/// request the gateway actually saw.
const METHOD: &str = "CONNECT";

/// The path a tunnel's rows carry: a tunnel has no path, and `/` is what the
/// rules match against (a host rule's default `*` matches it; a path-scoped
/// rule written for a specific endpoint does not, correctly: it cannot know
/// what the tunnel will carry).
const PATH: &str = "/";

/// Bound on the upstream dial, so a black-holed host answers the client with
/// a 502 instead of holding its CONNECT until the kernel gives up.
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

/// Why a tunnel was refused. The row is already written by the time this is
/// returned; [`refusal_response`] renders it.
pub enum Refusal {
    /// Policy answered: a block, a rate limit, an approval requirement, or
    /// an app the agent cannot reach. Carries the response those lanes give.
    /// Boxed, as `materialize_injections` boxes its response: the `Err` arm
    /// must not dwarf the `Ok(TcpStream)` the hot path returns
    /// (`clippy::result_large_err`).
    Policy(Box<Response<ForwardResponseBody>>),
    /// The destination guard refused the host.
    Destination(egress::DestinationNotAllowed),
    /// The name lookup for the host did not answer in time. Refused, never
    /// dialed: told apart from [`Self::Unreachable`] so the client learns it.
    LookupTimedOut { host: String },
    /// The host resolved to a permitted address that could not be dialed.
    Unreachable,
}

/// Decide a tunnel (host-level policy, then a guarded dial) and return the
/// connected upstream, ready to be relayed once the client's upgrade lands.
///
/// Decided BEFORE the 200: a refusal is a real HTTP answer the client can
/// read, where a tunnel closed right after a 200 is indistinguishable from a
/// flaky network. Every refusal leaves its row.
pub async fn open(
    proxy_ctx: &ProxyContext,
    host: &str,
    policy_rules_v2: &db::PolicyV2Rules,
    reachable_apps: &db::ReachableApps,
    cache: &dyn CacheStore,
) -> Result<TcpStream, Refusal> {
    let (hostname, port) = egress::split_authority(host, 443);
    let start = std::time::Instant::now();

    // A tunnel carries no credential (the `0`), so an unclaimed account
    // opens none: the CONNECT is refused as its requests on the other lane
    // are, since there is no TLS here to answer inside.
    if let Some(resp) = super::unclaimed::refuse(proxy_ctx, host, METHOD, PATH, 0, cache).await {
        return Err(Refusal::Policy(Box::new(resp)));
    }

    // The reachable-apps gate: a restricted workspace reaches
    // only the providers it was granted, on any lane.
    if let Some(provider) =
        context::hooks::app_access().refused_provider(hostname, PATH, reachable_apps)
    {
        warn!(host = %hostname, provider = %provider, "tunnel refused: app unavailable to workspace");
        record_refusal(
            proxy_ctx,
            host,
            StatusCode::FORBIDDEN,
            RequestDecision::Blocked {
                rule_name: format!("App unavailable: {provider}"),
            },
            None,
            start,
        );
        return Err(Refusal::Policy(Box::new(
            context::hooks::app_access().refusal(&provider, METHOD, PATH, hostname),
        )));
    }

    // The same first-match engine as every request, asked about the host.
    // `has_injections` is false by construction (nothing injects here) and
    // there is no winning connection, so connection-bound rules never match:
    // a tunnel is not any connection's traffic.
    let (decision, matched_rule) = policy_engine::evaluate(
        proxy_ctx,
        hostname,
        METHOD,
        PATH,
        policy::ConditionBody::None,
        false,
        policy::is_llm_host(host),
        None,
        &[],
        cache,
        policy_rules_v2,
    )
    .await;

    let workspace_id = proxy_ctx.workspace_id.as_deref();
    let session_id = proxy_ctx.session_id.as_deref();
    let refused: Option<(StatusCode, RequestDecision, Response<ForwardResponseBody>)> =
        match decision {
            PolicyDecision::Allow => None,
            PolicyDecision::Blocked { rule_name } => {
                warn!(host = %hostname, rule = %rule_name, "tunnel BLOCKED by policy rule");
                let resp =
                    response::blocked_by_policy(METHOD, PATH, &rule_name, session_id, workspace_id);
                Some((
                    StatusCode::FORBIDDEN,
                    RequestDecision::Blocked { rule_name },
                    resp,
                ))
            }
            // No request will ever arrive for a reviewer to see, so there is
            // nothing to hold: an approval requirement on the host is a
            // refusal, exactly as it is for a WebSocket upgrade.
            PolicyDecision::ManualApproval { .. } => {
                const RULE: &str = "Manual approval required";
                warn!(host = %hostname, "tunnel refused: the host requires approval, which a tunnel cannot hold");
                Some((
                    StatusCode::FORBIDDEN,
                    RequestDecision::Blocked {
                        rule_name: RULE.to_string(),
                    },
                    response::blocked_by_policy(METHOD, PATH, RULE, session_id, workspace_id),
                ))
            }
            PolicyDecision::RateLimited {
                rule_name,
                limit,
                window,
                retry_after_secs,
            } => {
                warn!(host = %hostname, rule = %rule_name, limit, window, "tunnel RATE LIMITED by policy rule");
                Some((
                    StatusCode::TOO_MANY_REQUESTS,
                    RequestDecision::RateLimited { rule_name },
                    response::rate_limited(limit, window, retry_after_secs),
                ))
            }
            // Unreachable while the deny-default carve spares un-injected
            // traffic; if the carve ever moves, this is the right answer.
            PolicyDecision::BlockedByDefaultPolicy => {
                warn!(host = %hostname, "tunnel BLOCKED by default deny policy");
                Some((
                    StatusCode::FORBIDDEN,
                    RequestDecision::BlockedByDefaultPolicy,
                    response::blocked_by_default_policy(
                        METHOD,
                        PATH,
                        host,
                        session_id,
                        workspace_id,
                    ),
                ))
            }
        };
    if let Some((status, decision, resp)) = refused {
        record_refusal(proxy_ctx, host, status, decision, matched_rule, start);
        return Err(Refusal::Policy(Box::new(resp)));
    }

    // Guarded dial: resolves, drops non-public addresses, connects to a
    // checked one. The guard's refusal is told apart from a plain dial
    // failure so the client learns which it was.
    match tokio::time::timeout(DIAL_TIMEOUT, egress::connect_tcp(hostname, port)).await {
        Ok(Ok(stream)) => Ok(stream),
        Ok(Err(e)) => {
            match egress::find_guard_refusal_anyhow(&e) {
                Some(egress::GuardRefusal::NotAllowed(refused)) => {
                    warn!(host = %hostname, "egress guard: refused non-public tunnel destination");
                    let refusal = egress::GuardRefusal::NotAllowed(refused.clone());
                    hooks::record_destination_refused(proxy_ctx, host, METHOD, PATH, &refusal);
                    return Err(Refusal::Destination(refused));
                }
                Some(refusal @ egress::GuardRefusal::LookupTimedOut(_)) => {
                    hooks::record_destination_refused(proxy_ctx, host, METHOD, PATH, &refusal);
                    return Err(Refusal::LookupTimedOut {
                        host: refusal.host().to_string(),
                    });
                }
                None => {}
            }
            warn!(host = %hostname, port, error = %e, "tunnel: upstream dial failed");
            Err(Refusal::Unreachable)
        }
        Err(_elapsed) => {
            warn!(host = %hostname, port, "tunnel: upstream dial timed out");
            Err(Refusal::Unreachable)
        }
    }
}

/// The CONNECT answer for a refused tunnel, shaped like the same refusal on
/// the other lanes so a client that handles one handles both.
#[must_use]
pub fn refusal_response(refusal: Refusal) -> Response<axum::body::Body> {
    match refusal {
        Refusal::Policy(resp) => resp.map(axum::body::Body::new),
        Refusal::Destination(refused) => {
            let resp: Response<ForwardResponseBody> = response::destination_not_allowed(&refused);
            resp.map(axum::body::Body::new)
        }
        Refusal::LookupTimedOut { host } => {
            let resp: Response<ForwardResponseBody> = response::destination_lookup_timeout(&host);
            resp.map(axum::body::Body::new)
        }
        Refusal::Unreachable => response::bad_gateway(),
    }
}

/// Relay the upgraded client connection and the dialed upstream until both
/// sides end, one fails, the pipe goes idle, the session stops, or shutdown
/// is signalled; then write the tunnel's one row.
///
/// A tunnel does not outlive its session. It carries no credential, but it
/// is the session's way out, and nothing inside it is a request the gateway
/// could ask about again. So the session is watched for as long as the
/// tunnel is open ([`crate::connect::open_connection_stopped`]: one watch a
/// session, which reads when the vault is flushed, at the session's end
/// date and once a minute). The
/// bytes are the client's own TLS, so there is nothing to say on the pipe:
/// both ends are closed.
///
/// Runs under the caller's shutdown guard, and ends itself on the signal: a
/// tunnel is a pipe with no completion to wait for, so holding the drain to
/// its deadline would only make every restart take the full budget and lose
/// this row when the runtime exits. Whatever grace a tunnel gets comes from
/// in front of the gateway (a load balancer's deregistration delay), before
/// the signal is ever sent. The guard is what makes the row deterministic:
/// the drain waits for this task to see the signal and write it.
pub async fn serve(
    upgraded: hyper::upgrade::Upgraded,
    mut upstream: TcpStream,
    // Marked by the client's socket, under any TLS the client reached the
    // gateway with. The upstream has none of the gateway's TLS to look under.
    activity: &relay::Activity,
    proxy_ctx: &ProxyContext,
    host: &str,
    pool: &sqlx::PgPool,
) {
    let start = std::time::Instant::now();
    let mut client = TokioIo::new(upgraded);
    let meter = relay::Meter::default();
    let mut shutdown_signal = shutdown::subscribe();
    let stopped = async {
        match (
            &proxy_ctx.organization_id,
            &proxy_ctx.workspace_id,
            &proxy_ctx.session_id,
        ) {
            (Some(organization_id), Some(vault_id), Some(session_id)) => {
                crate::connect::open_connection_stopped(pool, organization_id, vault_id, session_id)
                    .await
            }
            _ => std::future::pending().await,
        }
    };

    tokio::select! {
        outcome = relay::relay(&mut client, &mut upstream, relay::IDLE_TIMEOUT, activity, &meter) => {
            match outcome {
                Ok(()) => info!(
                    host = %host,
                    bytes_up = meter.to_server(),
                    bytes_down = meter.to_client(),
                    "tunnel closed"
                ),
                Err(e) => info!(
                    host = %host,
                    bytes_up = meter.to_server(),
                    bytes_down = meter.to_client(),
                    error = %e,
                    "tunnel ended"
                ),
            }
        }
        _ = shutdown_signal.wait() => {
            info!(
                host = %host,
                bytes_up = meter.to_server(),
                bytes_down = meter.to_client(),
                "tunnel cut by shutdown"
            );
        }
        why = stopped => {
            warn!(
                host = %host,
                reason = ?why,
                bytes_up = meter.to_server(),
                bytes_down = meter.to_client(),
                "tunnel closed: its session stopped"
            );
        }
    }
    // Dropped here, not at the end of the function: the two ends close
    // before the row is written, whichever arm ended the relay.
    drop(client);
    drop(upstream);

    // 200 is the status the client got; the latency is the tunnel's whole
    // life, which is what an operator reading the row wants to know.
    let Some(mut meta) = hooks::request_meta(
        proxy_ctx,
        host,
        METHOD,
        PATH,
        StatusCode::OK.as_u16(),
        elapsed_ms(start),
    ) else {
        return;
    };
    meta.decision = Some(RequestDecision::Tunneled {
        bytes_up: meter.to_server(),
        bytes_down: meter.to_client(),
    });
    telemetry::on_request(meta.into_event());
}

/// The row for a tunnel refused before anything was dialed.
fn record_refusal(
    proxy_ctx: &ProxyContext,
    host: &str,
    status: StatusCode,
    decision: RequestDecision,
    matched_rule: Option<policy::MatchedRule>,
    start: std::time::Instant,
) {
    let Some(mut meta) = hooks::request_meta(
        proxy_ctx,
        host,
        METHOD,
        PATH,
        status.as_u16(),
        elapsed_ms(start),
    ) else {
        return;
    };
    meta.decision = Some(decision);
    meta.matched_rule = matched_rule;
    telemetry::on_request(meta.into_event());
}

/// Saturating: a tunnel can outlive u32 milliseconds (49 days), and a
/// wrapped latency would be a lie in the row.
fn elapsed_ms(start: std::time::Instant) -> u32 {
    u32::try_from(start.elapsed().as_millis()).unwrap_or(u32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    use http_body_util::BodyExt;

    /// The plain dial path (no environment proxy), end to end through this
    /// lane: a resolver that never answers refuses the tunnel with a 504 and
    /// its own code, at the lookup's limit and not at the longer dial bound,
    /// so the client is not told the host is unreachable.
    ///
    /// The clock is paused: the limit passes without a real wait. No network:
    /// the name's lookup is replaced before the resolver is asked.
    #[tokio::test(start_paused = true)]
    async fn a_lookup_that_never_answers_refuses_the_tunnel_with_a_504() {
        // A whole identity: a request with a missing part is blocked before
        // any dial, and this test is about the dial.
        let ctx = ProxyContext {
            workspace_id: Some("ws_1".into()),
            organization_id: Some("org_1".into()),
            session_id: Some("session_1".into()),
            session_name: None,
            session_token: "test-token".to_string(),
            unclaimed_until_ms: None,
        };
        let cache = cache::in_memory();
        let host = format!("{}:443", egress::NEVER_ANSWERS);

        let asked = tokio::time::Instant::now();
        let opened = tokio::time::timeout(
            DIAL_TIMEOUT * 4,
            open(
                &ctx,
                &host,
                &db::PolicyV2Rules::default(),
                &db::ReachableApps::default(),
                &*cache,
            ),
        )
        .await
        .expect("the dial has no time limit");
        assert_eq!(asked.elapsed(), egress::LOOKUP_TIMEOUT);

        let refusal = match opened {
            Ok(_) => panic!("a host whose lookup never answered was dialed"),
            Err(refusal) => refusal,
        };
        assert!(
            matches!(&refusal, Refusal::LookupTimedOut { host } if host == egress::NEVER_ANSWERS),
            "expected the lookup's own refusal",
        );

        let response = refusal_response(refusal);
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("JSON body");
        assert_eq!(body["error"], "destination_lookup_timeout");
        assert_eq!(body["host"], egress::NEVER_ANSWERS);
    }

    /// An unclaimed account opens no tunnel: the CONNECT is refused with
    /// `claim_required` before the host is looked up. The host here never
    /// answers a lookup, so an answer at once means nothing was asked.
    #[tokio::test(start_paused = true)]
    async fn an_unclaimed_account_is_refused_the_tunnel_before_any_lookup() {
        let ctx = ProxyContext {
            workspace_id: Some("ws_1".into()),
            organization_id: Some("org_1".into()),
            session_id: Some("session_1".into()),
            session_name: None,
            session_token: "test-token".to_string(),
            // 22 Dec 2026, 10:00 UTC.
            unclaimed_until_ms: Some(1_797_933_600_000),
        };
        let cache = cache::in_memory();
        let host = format!("{}:443", egress::NEVER_ANSWERS);

        let asked = tokio::time::Instant::now();
        let opened = open(
            &ctx,
            &host,
            &db::PolicyV2Rules::default(),
            &db::ReachableApps::default(),
            &*cache,
        )
        .await;
        assert_eq!(asked.elapsed(), Duration::ZERO);

        let Err(refusal) = opened else {
            panic!("an unclaimed account opened a tunnel");
        };
        let response = refusal_response(refusal);
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            response.headers()[response::DECISION_HEADER],
            "claim_required"
        );
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&bytes).expect("JSON body");
        assert_eq!(body["error"], "claim_required");
    }
}

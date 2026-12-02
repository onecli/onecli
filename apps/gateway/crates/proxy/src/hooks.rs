//! Forward hooks: extension points for the request forwarding pipeline.
//!
//! The request scope check and the usage meter are the build's hooks
//! (`context::hooks`); with the defaults every check here is a passthrough.

use futures_util::TryStreamExt;
use hyper::body::{Bytes, Frame};
use hyper::Response;
use tracing::warn;

use super::mitm::ResolvedRules;
use context::hooks::{Admit, MeteredCall, ScopedRequest, UsageMeter};
use context::ProxyContext;

// ── Shared types ────────────────────────────────────────────────────────

// The response-stream aliases live in `context` (shared with the hooks that
// build responses); re-exported so existing paths hold.
pub use context::{BodyStream, ForwardResponseBody};

/// Common telemetry fields for a proxied request, passed from forward to hooks.
/// Lives in `telemetry::core`; re-exported here for the forwarding path.
pub use telemetry::core::RequestMeta;

// ── Hooks ───────────────────────────────────────────────────────────────

/// Whether the request scope check needs the buffered request body to decide
/// (e.g. a check that reads the JSON body of a call).
pub fn needs_request_body(rules: &ResolvedRules, host: &str, method: &str, path: &str) -> bool {
    context::hooks::request_scope().needs_body(rules.access_limit.as_ref(), host, method, path)
}

/// Refuse a request whose access limit allows nothing, before any credential
/// is materialized or served. An empty scope is the composition of an org
/// boundary with a workspace selection that do not overlap — no request can ever
/// be in scope, so this precedes the per-request checks and the credential
/// mint itself.
pub fn refuse_empty_scope(
    rules: &ResolvedRules,
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
) -> Option<Response<ForwardResponseBody>> {
    let scope = context::hooks::request_scope();
    if !scope.allows_nothing(rules.access_limit.as_ref()) {
        return None;
    }
    // Returns before forward.rs emits its own telemetry, so log here — a block
    // the operator can't see in the activity feed may as well not have a
    // reason. Same treatment as the scope refusal in `pre_forward`.
    emit_block_telemetry(proxy_ctx, host, method, path, "Access limit allows nothing");
    Some(scope.allows_nothing_response())
}

pub async fn pre_forward(
    rules: &ResolvedRules,
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    headers: &hyper::HeaderMap,
    body: Option<&[u8]>,
) -> Option<Response<ForwardResponseBody>> {
    // The request scope check. It runs before any approval wait and long
    // before the usage meter (`admit_call`), so a request refused here is
    // never metered.
    let request = ScopedRequest {
        host,
        method,
        path,
        headers,
        body,
    };
    if let Some(refusal) = context::hooks::request_scope()
        .check(rules.access_limit.as_ref(), &request)
        .await
    {
        warn!(host = %common::util::strip_port(host), path = %super::log_redact::redact_for_log(path), reason = %refusal.reason, "request outside its access limit");
        // The block returns before forward.rs emits telemetry, so log it here —
        // surfaces as a "Blocked" row in the activity feed.
        emit_block_telemetry(proxy_ctx, host, method, path, &refusal.rule_name);
        return Some(refusal.response);
    }
    None
}

/// Ask the usage meter whether a call may be sent. `Some` is the meter's
/// refusal, to answer with in place of sending. Only a call that carries a
/// credential is metered: one with nothing added is never asked about.
pub async fn admit_call(
    meter: &dyn UsageMeter,
    rules: &ResolvedRules,
    proxy_ctx: &ProxyContext,
    host: &str,
    injection_count: usize,
) -> Option<Response<ForwardResponseBody>> {
    if injection_count == 0 {
        return None;
    }
    match meter.admit(proxy_ctx, host, &rules.plan).await {
        Admit::Allow => None,
        Admit::Refuse(resp) => Some(resp),
    }
}

/// Tell the usage meter the upstream answered a credentialed call. Returns
/// at once: the meter never makes the request wait. A call with nothing
/// added, or one with no organization to count it under, is not recorded.
pub fn record_call(
    meter: &dyn UsageMeter,
    rules: &ResolvedRules,
    proxy_ctx: &ProxyContext,
    injection_count: usize,
    request_id: &str,
) {
    if injection_count == 0 {
        return;
    }
    let Some(organization_id) = proxy_ctx.organization_id.clone() else {
        return;
    };
    meter.record(MeteredCall {
        organization_id,
        vault_id: proxy_ctx.vault_id.clone(),
        agent_id: proxy_ctx.agent_id.clone(),
        request_id: request_id.to_string(),
        plan: rules.plan.clone(),
    });
}

/// Record the request and stream the upstream body back.
pub fn track_and_wrap(
    meta: RequestMeta,
    stream: impl futures_util::Stream<Item = Result<Bytes, reqwest::Error>> + Send + 'static,
) -> BodyStream {
    telemetry::on_request(meta.into_event());
    Box::pin(stream.map_ok(Frame::data))
}

// ── Request telemetry ───────────────────────────────────────────────────

/// Current UTC time as an ISO 8601 string, the format every telemetry
/// timestamp is recorded in, on every lane.
pub fn iso_now() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Iso8601::DEFAULT)
        .unwrap_or_default()
}

/// The telemetry fields every request-log event shares, on every lane:
/// who (from the proxy context), where (host, the query-stripped path, the
/// provider the request is attributed to), what came back (status, latency).
/// `None` for an unauthenticated request, which is never logged.
///
/// The decision, injection facts, and log-row linkage are the caller's: this
/// starts every event as an un-injected plain allow, and each emitter sets
/// what it knows. The provider is the one the agent's guidance is about
/// (`apps::guidance_provider_for`): the injecting provider for the host and
/// path, else the provider owning the host as a non-injecting alias, else
/// the bare hostname.
#[must_use]
pub fn request_meta(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    status: u16,
    latency_ms: u32,
) -> Option<RequestMeta> {
    let workspace_id = proxy_ctx.workspace_id.as_deref()?;
    let agent_id = proxy_ctx.agent_id.as_deref()?;
    let hostname = common::util::strip_port(host);
    let (provider, _) = apps::guidance_provider_for(hostname, path).unwrap_or((hostname, hostname));
    let telemetry_path = path.split('?').next().unwrap_or(path);
    Some(RequestMeta {
        org_id: proxy_ctx
            .organization_id
            .as_deref()
            .unwrap_or("")
            .to_string(),
        workspace_id: workspace_id.to_string(),
        agent_id: agent_id.to_string(),
        agent_name: proxy_ctx
            .agent_name
            .as_deref()
            .unwrap_or("unknown")
            .to_string(),
        method: method.to_string(),
        host: host.to_string(),
        path: telemetry_path.to_string(),
        provider: provider.to_string(),
        status,
        latency_ms,
        injection_count: 0,
        timestamp: iso_now(),
        injected: false,
        connection_label: None,
        existing_log_id: None,
        decision: None,
        matched_rule: None,
        statement: None,
        item_refs: Vec::new(),
        // No agent credential carries its own id on this path yet, so the
        // agent id stands in. Never the token.
        credential_id: Some(agent_id.to_string()),
        vault_id: proxy_ctx.vault_id.clone(),
        credential_unavailable: false,
    })
}

/// Label a row with the app connection that actually injected into it.
/// `request_meta` resolves the provider from the host, which cannot tell two
/// apps on one host apart: every GitHub App request resolved to `github`, so
/// the app was invisible in the activity feed. Uncredentialed rows keep the
/// host's provider. Every caller records a request that was really sent, so
/// this also flags a granted secret that was skipped
/// (`ResolvedRules::credential_skipped`).
pub(crate) fn attribute_to_connection(
    meta: &mut RequestMeta,
    rules: &ResolvedRules,
    injection_count: usize,
) {
    meta.credential_unavailable = rules.credential_skipped;
    if injection_count == 0 {
        return;
    }
    if let Some(provider) = rules.winning_provider.as_deref() {
        meta.provider = provider.to_string();
    }
}

/// Emits a request-log event for a request the guard blocked. The guard
/// returns before `forward.rs` runs its normal telemetry, so without this the
/// denial would be invisible in the activity feed. Mirrors the policy-refusal
/// rows in `forward.rs`; renders as a red "Blocked" row attributed to
/// `rule_name`.
pub(crate) fn emit_block_telemetry(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    rule_name: &str,
) {
    // Every guard block is a 403 Forbidden, decided before anything was
    // forwarded (no latency, no spend). Guard blocks (the scope check) are
    // not v2 policy rules, so no rule is attributed.
    let Some(mut meta) = request_meta(proxy_ctx, host, method, path, 403, 0) else {
        return;
    };
    meta.decision = Some(telemetry::core::RequestDecision::Blocked {
        rule_name: rule_name.to_string(),
    });
    telemetry::on_request(meta.into_event());
}

/// Records a request the gateway answered with its own guidance instead of
/// an upstream response (`error` is the guidance code in the body, e.g.
/// `connection_host_mismatch`). Its own decision, `NeedsConnection`, because
/// an un-injected `Allowed` row is never persisted: without it the failure
/// an agent hit (the Salesforce and Snowflake incidents) was visible only in
/// server logs, never in the activity feed.
pub(crate) fn record_needs_connection(mut meta: RequestMeta, error: &str) {
    meta.decision = Some(telemetry::core::RequestDecision::NeedsConnection {
        error: error.to_string(),
    });
    telemetry::on_request(meta.into_event());
}

/// Records a destination-guard refusal (`crate::egress`): decided before
/// anything was dialed, so no latency and no spend. Shared by the HTTP
/// forward path, the WebSocket upgrade and the tunnel. Un-injected and not a
/// policy rule, so without its own decision the row would be dropped and an
/// agent probing internal addresses would leave no trace in the activity feed.
///
/// The row's status is the one the agent received: 403 for an address that is
/// not allowed, 504 for a lookup that timed out. Both carry the guard's
/// decision, since in both the guard is what stopped the request.
pub(crate) fn record_destination_refused(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    refusal: &crate::egress::GuardRefusal,
) {
    let status = match refusal {
        crate::egress::GuardRefusal::NotAllowed(_) => 403,
        crate::egress::GuardRefusal::LookupTimedOut(_) => 504,
    };
    let Some(mut meta) = request_meta(proxy_ctx, host, method, path, status, 0) else {
        return;
    };
    meta.decision = Some(telemetry::core::RequestDecision::DestinationRefused);
    telemetry::on_request(meta.into_event());
}

/// Records a cleartext refusal: a plain `http://` request that would
/// have carried a credential not allowed over clear text. A 403 decided
/// before anything was dialed, un-injected, so it needs its own decision to
/// leave a row. The path is stored query-stripped, like every row.
pub fn record_cleartext_refused(proxy_ctx: &ProxyContext, host: &str, method: &str, path: &str) {
    let Some(mut meta) = request_meta(proxy_ctx, host, method, path, 403, 0) else {
        return;
    };
    meta.decision = Some(telemetry::core::RequestDecision::CleartextRefused);
    telemetry::on_request(meta.into_event());
}

/// Records the `connection_host_mismatch` answer to a request that never
/// reached its upstream (the host did not resolve or refused): the
/// transport-failure twin of the guidance answers in `forward.rs`, shared by
/// the CONNECT (MITM) and absolute-form HTTP proxy paths. The Snowflake
/// incident took exactly this path: `api.snowflake.com` does not resolve.
pub fn record_host_mismatch_failure(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    start: std::time::Instant,
) {
    record_unforwarded_guidance(
        proxy_ctx,
        host,
        method,
        path,
        start,
        hyper::StatusCode::MISDIRECTED_REQUEST,
        super::response::ERROR_CONNECTION_HOST_MISMATCH,
    );
}

/// Records the `connection_needs_reconnect` answer to a request resolution
/// refused before policy (its connection's provider refused the stored
/// credential for good), shared by the CONNECT (MITM) and absolute-form HTTP
/// proxy paths. Without it the request, which used to show as an injected
/// 401, would vanish from the activity feed.
pub fn record_needs_reconnect(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    start: std::time::Instant,
) {
    record_unforwarded_guidance(
        proxy_ctx,
        host,
        method,
        path,
        start,
        hyper::StatusCode::UNAUTHORIZED,
        super::response::ERROR_CONNECTION_NEEDS_RECONNECT,
    );
}

/// A guidance answer (`error`, sent with `status`) to a request the gateway
/// never forwarded: recorded as `NeedsConnection`, like the guidance answers
/// `forward.rs` gives after an upstream response.
fn record_unforwarded_guidance(
    proxy_ctx: &ProxyContext,
    host: &str,
    method: &str,
    path: &str,
    start: std::time::Instant,
    status: hyper::StatusCode,
    error: &str,
) {
    if let Some(meta) = request_meta(
        proxy_ctx,
        host,
        method,
        path,
        status.as_u16(),
        start.elapsed().as_millis() as u32,
    ) {
        record_needs_connection(meta, error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent_ctx() -> ProxyContext {
        ProxyContext {
            workspace_id: Some("ws".into()),
            organization_id: Some("org".into()),
            agent_id: Some("agent".into()),
            agent_name: None,
            agent_identifier: None,
            agent_token: "aoc_test".into(),
            vault_id: None,
        }
    }

    /// The one builder every forward-path request-log row goes through: an
    /// unauthenticated request is never logged, the query string never
    /// reaches the log, and each row starts as an un-injected plain allow
    /// for its emitter to qualify.
    #[test]
    fn request_meta_is_the_shared_row_contract() {
        let mut anonymous = agent_ctx();
        anonymous.agent_id = None;
        assert!(request_meta(&anonymous, "api.github.com", "GET", "/user", 200, 1).is_none());

        let meta = request_meta(
            &agent_ctx(),
            "api.github.com:443",
            "GET",
            "/user?access_token=leak",
            200,
            7,
        )
        .expect("authenticated request");
        assert_eq!(meta.path, "/user", "the query never reaches the log");
        assert_eq!(meta.host, "api.github.com:443");
        assert_eq!(meta.provider, "github");
        assert_eq!(meta.agent_name, "unknown");
        assert_eq!((meta.status, meta.latency_ms), (200, 7));
        assert!(!meta.injected && meta.injection_count == 0);
        assert!(meta.decision.is_none() && meta.existing_log_id.is_none());
        assert_eq!(meta.vault_id, None, "no profile row, no vault on the row");
        let mut on_profile = agent_ctx();
        on_profile.vault_id = Some("ws".into());
        let meta = request_meta(&on_profile, "api.github.com", "GET", "/user", 200, 1)
            .expect("authenticated request");
        assert_eq!(meta.vault_id.as_deref(), Some("ws"));

        // A non-injecting alias host is attributed to the provider that owns
        // it; an unknown host to itself (port stripped).
        let alias = request_meta(&agent_ctx(), "login.salesforce.com", "GET", "/", 401, 0);
        assert_eq!(alias.expect("row").provider, "salesforce");
        let unknown = request_meta(&agent_ctx(), "example.com:8443", "GET", "/", 200, 0);
        assert_eq!(unknown.expect("row").provider, "example.com");
    }
}

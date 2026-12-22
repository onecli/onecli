//! Request telemetry.
//!
//! Combines the sinks in one background flush loop:
//! 1. **Postgres** batch INSERT: request audit log (every build)
//! 2. **Product analytics** batch capture: fire-and-forget, off unless the
//!    build passes an [`Analytics`] destination with both a key and a host
//! 3. **Redis** daily credit counters, for the usage display (2xx only);
//!    on an OSS deployment without Redis these land in the in-memory cache
//!
//! Zero latency impact on the request path: events are buffered in a channel
//! and flushed every 5 seconds or when the buffer reaches 500 events.
//!
//! The [`core`] submodule holds the event types, the channel, and the flush
//! plumbing the request hooks share; this crate owns the sinks.

pub mod core;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use futures_util::{stream, StreamExt};
use serde_json::{json, Value};
use sqlx::PgPool;
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::core::{
    collect_batch, extract_columns, CHANNEL_CAPACITY, CLEARTEXT_GUARD_RULE_NAME,
    DESTINATION_GUARD_RULE_NAME, FLUSH_BATCH_SIZE, SENDER,
};
use cache::CacheStore;
use common::service_ref::ServiceKind;

// Re-export shared types for consumer code
pub use crate::core::{on_request, RequestEvent};

// ── Postgres batch INSERT (with extra_data JSONB for token usage) ─────

fn is_llm_provider(provider: &str) -> bool {
    matches!(
        provider,
        "anthropic" | "openai" | "deepseek" | "groq" | "openrouter"
    ) || policy::is_llm_host(provider)
}

/// Whether an event is written to `request_logs`. Injected or non-allowed
/// requests always are. With `keeps_model_calls`, so is un-injected, allowed
/// traffic to a model provider (token usage and spend visibility); without
/// it the audit stays the narrower one, so a deployment that did not log
/// those rows before never starts to. The answer is a parameter so both
/// arms are table-tested.
fn keeps_event(e: &RequestEvent, keeps_model_calls: bool) -> bool {
    e.injected
        || !matches!(e.decision, crate::core::RequestDecision::Allowed)
        || (keeps_model_calls && is_llm_provider(&e.provider))
}

async fn insert_batch(
    pool: &PgPool,
    events: &[RequestEvent],
    keeps_model_calls: bool,
) -> Result<(), sqlx::Error> {
    let injected: Vec<&RequestEvent> = events
        .iter()
        .filter(|e| keeps_event(e, keeps_model_calls))
        .collect();
    if injected.is_empty() {
        return Ok(());
    }
    let c = extract_columns(&injected);
    let extra_data: Vec<Option<String>> =
        injected.iter().map(|e| serialize_extra_data(e)).collect();

    sqlx::query(
        "INSERT INTO request_logs (id, vault_id, agent_session_id, method, host, path, provider, status, latency_ms, injection_count, extra_data, matched_rule_logical_id, service_ids, decision)
         SELECT id, vault_id, agent_session_id, method, host, path, provider, status, latency_ms, injection_count, ed::jsonb, matched_rule_logical_id, service_ids::text[], decision
         FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::int4[], $9::int4[], $10::int4[], $11::text[], $12::text[], $13::text[], $14::text[])
         AS t(id, vault_id, agent_session_id, method, host, path, provider, status, latency_ms, injection_count, ed, matched_rule_logical_id, service_ids, decision)",
    )
    .bind(&c.ids)
    .bind(&c.workspace_ids)
    .bind(&c.session_ids)
    .bind(&c.methods)
    .bind(&c.hosts)
    .bind(&c.paths)
    .bind(&c.providers)
    .bind(&c.statuses)
    .bind(&c.latencies)
    .bind(&c.injections)
    .bind(&extra_data)
    .bind(&c.matched_rule_logical_ids)
    .bind(&c.service_ids)
    .bind(&c.decisions)
    .execute(pool)
    .await?;

    Ok(())
}

/// The `(id, kind, organization)` of every service a flush window used, once
/// each. Pure so the dedup is unit-testable.
fn used_services(events: &[RequestEvent]) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut seen: HashSet<(&str, ServiceKind, &str)> = HashSet::new();
    let mut order: Vec<(&str, ServiceKind, &str)> = Vec::new();
    for event in events {
        for service in &event.service_refs {
            let key = (service.id.as_str(), service.kind, event.org_id.as_str());
            if seen.insert(key) {
                order.push(key);
            }
        }
    }
    let seen = order;
    let kind = |k: ServiceKind| match k {
        ServiceKind::Secret => "secret",
        ServiceKind::AppConnection => "app_connection",
    };
    (
        seen.iter().map(|(id, _, _)| (*id).to_string()).collect(),
        seen.iter().map(|(_, k, _)| kind(*k).to_string()).collect(),
        seen.iter().map(|(_, _, org)| (*org).to_string()).collect(),
    )
}

/// Stamp `last_used_at` on the services a flush window used, at most once per
/// service per hour: one statement per flush, whatever the window holds. Each
/// id is fenced by the organization of the request that used it, so an id
/// can never touch another organization's row. Returns the rows written.
async fn touch_last_used(pool: &PgPool, events: &[RequestEvent]) -> Result<u64, sqlx::Error> {
    let (ids, kinds, orgs) = used_services(events);
    if ids.is_empty() {
        return Ok(0);
    }
    let (written,): (i64,) = sqlx::query_as(
        r#"WITH used AS (
             SELECT DISTINCT id, kind, org FROM UNNEST($1::text[], $2::text[], $3::text[]) AS t(id, kind, org)
           ), s AS (
             UPDATE secrets s SET last_used_at = now()
             FROM used u
             WHERE u.kind = 'secret' AND s.id = u.id AND s.deleted_at IS NULL
               AND (s.last_used_at IS NULL OR s.last_used_at < now() - interval '1 hour')
               AND (s.organization_id = u.org
                    OR EXISTS (SELECT 1 FROM vaults w
                               WHERE w.id = s.vault_id AND w.organization_id = u.org))
             RETURNING s.id
           ), c AS (
             UPDATE app_connections c SET last_used_at = now()
             FROM used u
             WHERE u.kind = 'app_connection' AND c.id = u.id AND c.deleted_at IS NULL
               AND (c.last_used_at IS NULL OR c.last_used_at < now() - interval '1 hour')
               AND (c.organization_id = u.org
                    OR EXISTS (SELECT 1 FROM vaults w
                               WHERE w.id = c.vault_id AND w.organization_id = u.org))
             RETURNING c.id
           )
           SELECT (SELECT count(*) FROM s) + (SELECT count(*) FROM c)"#,
    )
    .bind(&ids)
    .bind(&kinds)
    .bind(&orgs)
    .fetch_one(pool)
    .await?;
    Ok(u64::try_from(written).unwrap_or(0))
}

async fn update_batch(pool: &PgPool, events: &[RequestEvent]) {
    for event in events {
        let Some(log_id) = event.existing_log_id.as_ref() else {
            continue;
        };
        let extra = serialize_extra_data(event).unwrap_or_else(|| "{}".to_string());
        // The resolution sets the final decision word too (an approval row
        // stays `approval`). An approved request injects only after the
        // pending row was written, so its services arrive here.
        if let Err(e) = sqlx::query(
            "UPDATE request_logs \
             SET status = $1, latency_ms = $2, \
                 extra_data = COALESCE(extra_data, '{}'::jsonb) || $3::jsonb, \
                 decision = $5, \
                 service_ids = CASE WHEN cardinality($6::text[]) > 0 \
                                 THEN $6::text[] ELSE service_ids END \
             WHERE id = $4",
        )
        .bind(event.status as i32)
        .bind(event.latency_ms as i32)
        .bind(&extra)
        .bind(log_id)
        .bind(event.decision.column())
        .bind(crate::core::pg_text_array(&event.service_refs))
        .execute(pool)
        .await
        {
            warn!(log_id = %log_id, error = %e, "telemetry approval update failed");
        }
    }
}

fn serialize_extra_data(event: &RequestEvent) -> Option<String> {
    use crate::core::RequestDecision;

    let has_decision = !matches!(event.decision, RequestDecision::Allowed);
    let has_label = event.connection_label.is_some();
    // A rule-decided ALLOW carries no decision label but still needs its
    // matched-rule name recorded (prod byte-compat: only fires when Some,
    // which requires the flag-gated v2 engine to have decided).
    let has_matched = event.matched_rule.is_some();
    if !has_decision
        && !has_label
        && !has_matched
        && event.statement.is_none()
        && !event.credential_unavailable
    {
        return None;
    }
    let mut obj = serde_json::json!({});
    match event.decision {
        RequestDecision::Blocked { ref rule_name } => {
            obj["decision"] = serde_json::json!("blocked");
            obj["blocked_by_rule"] = serde_json::json!(rule_name);
        }
        RequestDecision::RateLimited { ref rule_name } => {
            obj["decision"] = serde_json::json!("rate_limited");
            obj["blocked_by_rule"] = serde_json::json!(rule_name);
        }
        RequestDecision::ApprovalPending {
            ref approval_id,
            ref triggered_at,
            generic_card,
        } => {
            obj["decision"] = serde_json::json!("approval_pending");
            obj["approval_id"] = serde_json::json!(approval_id);
            obj["triggered_at"] = serde_json::json!(triggered_at);
            obj["card"] = serde_json::json!(if generic_card { "generic" } else { "dedicated" });
        }
        RequestDecision::ApprovalDenied {
            ref approval_id,
            ref reason,
            ref triggered_at,
            ref resolved_at,
            ref approved_by,
        } => {
            obj["decision"] = serde_json::json!("approval_denied");
            obj["approval_id"] = serde_json::json!(approval_id);
            obj["approval_reason"] = serde_json::json!(reason);
            obj["triggered_at"] = serde_json::json!(triggered_at);
            obj["resolved_at"] = serde_json::json!(resolved_at);
            obj["approved_by"] = serde_json::json!(approved_by);
        }
        RequestDecision::ApprovalApproved {
            ref approval_id,
            ref triggered_at,
            ref resolved_at,
            ref approved_by,
        } => {
            obj["decision"] = serde_json::json!("approval_approved");
            obj["approval_id"] = serde_json::json!(approval_id);
            obj["triggered_at"] = serde_json::json!(triggered_at);
            obj["resolved_at"] = serde_json::json!(resolved_at);
            obj["approved_by"] = serde_json::json!(approved_by);
        }
        RequestDecision::BlockedByDefaultPolicy => {
            obj["decision"] = serde_json::json!("blocked_by_default_policy");
        }
        RequestDecision::NeedsConnection { ref error } => {
            obj["decision"] = serde_json::json!("needs_connection");
            obj["guidance_error"] = serde_json::json!(error);
        }
        // Recorded as a block so the feed's existing "Blocked" rendering and
        // its `blocked_by_rule` attribution apply; the guard is not a policy
        // rule, so the attribution names the guard itself.
        RequestDecision::DestinationRefused => {
            obj["decision"] = serde_json::json!("blocked");
            obj["blocked_by_rule"] = serde_json::json!(DESTINATION_GUARD_RULE_NAME);
        }
        // A block by fixed behavior too: the label names no service, so
        // the row says why without saying which credential was held back.
        RequestDecision::CleartextRefused => {
            obj["decision"] = serde_json::json!("blocked");
            obj["blocked_by_rule"] = serde_json::json!(CLEARTEXT_GUARD_RULE_NAME);
        }
        // The tunnel's one row: the feed renders the decision, the byte counts
        // are what an operator has instead of a URL and a body.
        RequestDecision::Tunneled {
            bytes_up,
            bytes_down,
        } => {
            obj["decision"] = serde_json::json!("tunneled");
            obj["bytes_up"] = serde_json::json!(bytes_up);
            obj["bytes_down"] = serde_json::json!(bytes_down);
        }
        RequestDecision::Allowed => {}
    }
    if let Some(ref label) = event.connection_label {
        obj["connection_label"] = serde_json::json!(label);
    }
    // The display name + scope beside the typed column (the name survives rule
    // deletion; the logical id survives republishes; the scope lets the API
    // read side redact ORG rule names for non-admin viewers, per the
    // reflections' redaction contract).
    if let Some(ref matched) = event.matched_rule {
        obj["matched_rule_name"] = serde_json::json!(matched.name);
        obj["matched_rule_scope"] = serde_json::json!(matched.scope);
    }
    if let Some(ref statement) = event.statement {
        obj["statement"] = serde_json::json!(statement);
    }
    // Decision detail beside the `decision` column, whose words stay as they
    // are: a selected secret was skipped. A flag only, never which or why.
    if event.credential_unavailable {
        obj["credential_unavailable"] = serde_json::json!(true);
    }
    Some(obj.to_string())
}

const REDIS_REQUEST_TTL_SECS: u64 = 45 * 24 * 60 * 60;
const REDIS_FLUSH_CONCURRENCY: usize = 64;

struct FlushContext {
    pool: PgPool,
    cache: Arc<dyn CacheStore>,
    posthog_api_key: String,
    posthog_url: String,
    environment: String,
    version: String,
    http_client: reqwest::Client,
    keeps_model_calls: bool,
}

/// Where product analytics go: a batch endpoint's host and its project key.
/// The build that carries a destination reads it from its own settings.
#[derive(Debug, Clone, Default)]
pub struct Analytics {
    pub api_key: String,
    pub host: String,
}

/// Initialize the telemetry background flush task.
/// Must be called once at startup from `main()`. `keeps_model_calls`: also
/// log un-injected, allowed calls to model providers (see `keeps_event`).
pub fn init(
    pool: PgPool,
    cache: Arc<dyn CacheStore>,
    analytics: Option<Analytics>,
    keeps_model_calls: bool,
) {
    // No baked-in defaults: analytics stay off unless BOTH a key and a host
    // are present. An API key with nowhere to send it is still off.
    let Analytics {
        api_key,
        host: api_host,
    } = analytics.unwrap_or_default();
    let api_key = if api_host.is_empty() {
        String::new()
    } else {
        api_key
    };

    let (tx, rx) = mpsc::channel::<RequestEvent>(CHANNEL_CAPACITY);
    SENDER.set(tx).ok();

    let environment = std::env::var("ENVIRONMENT").unwrap_or_else(|_| "dev".to_string());
    let version = common::version::app_version();

    let ctx = FlushContext {
        pool,
        cache,
        posthog_url: format!("{api_host}/batch"),
        posthog_api_key: api_key,
        environment,
        version,
        http_client: reqwest::Client::new(),
        keeps_model_calls,
    };

    crate::core::spawn_flush_loop(flush_loop(rx, ctx));
    info!("telemetry initialized");
}

async fn flush_loop(mut rx: mpsc::Receiver<RequestEvent>, ctx: FlushContext) {
    let mut buffer: Vec<RequestEvent> = Vec::with_capacity(FLUSH_BATCH_SIZE);

    loop {
        if !collect_batch(&mut rx, &mut buffer).await {
            break;
        }

        if buffer.is_empty() {
            continue;
        }

        // Partition: events with existing_log_id are token-merge UPDATEs
        // (for approved approval requests), the rest are regular INSERTs.
        let mut updates = Vec::new();
        let mut regular = Vec::new();
        for event in buffer.drain(..) {
            if event.existing_log_id.is_some() {
                updates.push(event);
            } else {
                regular.push(event);
            }
        }

        // 1a. Postgres batch INSERT (regular events)
        if let Err(e) = insert_batch(&ctx.pool, &regular, ctx.keeps_model_calls).await {
            warn!(count = regular.len(), error = %e, "telemetry postgres batch failed");
        }

        // 1b. Postgres token-merge UPDATEs (approved approval events)
        if !updates.is_empty() {
            update_batch(&ctx.pool, &updates).await;
        }

        // Recombine for PostHog + Redis flushes (they need all events)
        buffer.extend(regular);
        buffer.extend(updates);

        // 1c. When each used service was last used (at most hourly per service)
        if let Err(e) = touch_last_used(&ctx.pool, &buffer).await {
            warn!(error = %e, "telemetry last used update failed");
        }

        // 2. PostHog batch analytics (self-disabled without an API key)
        if !ctx.posthog_api_key.is_empty() {
            flush_posthog(&ctx, &buffer).await;
        }

        // 3. Redis credit counters (2xx only)
        flush_redis(&ctx, &buffer).await;

        buffer.clear();
    }
}

// ── PostHog ──────────────────────────────────────────────────────────────

/// The PostHog `/batch` entries for a flush window: injected events only.
/// Pure so the filter and the event shape are unit-testable.
fn build_injection_batch(events: &[RequestEvent], environment: &str, version: &str) -> Vec<Value> {
    events
        .iter()
        .filter(|ev| ev.injected)
        .map(|ev| {
            json!({
                "event": "injection",
                "distinct_id": ev.workspace_id,
                "properties": {
                    "session_id": ev.session_id,
                    "session_name": ev.session_name,
                    "host": ev.host,
                    "provider": ev.provider,
                    "method": ev.method,
                    "status": ev.status,
                    "path": ev.path,
                    "latency_ms": ev.latency_ms,
                    "injection_count": ev.injection_count,
                    "environment": environment,
                    "gateway_version": version,
                },
                "timestamp": ev.timestamp,
            })
        })
        .collect()
}

async fn flush_posthog(ctx: &FlushContext, events: &[RequestEvent]) {
    let batch = build_injection_batch(events, &ctx.environment, &ctx.version);

    // A flush window with no injected events must not POST at all: PostHog's
    // ingestion rejects `"batch": []` with 400 "request holds no event", and
    // every quiet window used to trip exactly that. Same guard the redis sink
    // carries.
    if batch.is_empty() {
        return;
    }

    let count = batch.len();
    let payload = json!({
        "api_key": ctx.posthog_api_key,
        "batch": batch,
    });

    match ctx
        .http_client
        .post(&ctx.posthog_url)
        .json(&payload)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {}
        Ok(resp) => {
            // The body is PostHog's error JSON (e.g. a validation_error
            // detail): small, secret-free, and the difference between a
            // diagnosable failure and a bare status code.
            let status = resp.status();
            let body: String = resp
                .text()
                .await
                .unwrap_or_default()
                .chars()
                .take(512)
                .collect();
            warn!(status = %status, count, body = %body, "posthog batch flush failed");
        }
        Err(e) => {
            warn!(error = %e, count, "posthog batch flush error");
        }
    }
}

// ── Redis credit counters ────────────────────────────────────────────────
// Key format must match the API's `redis-keys.ts` (the hosted build's clients)

async fn flush_redis(ctx: &FlushContext, events: &[RequestEvent]) {
    use std::fmt::Write;

    let today = today_utc();

    // Pre-aggregate: count 2xx events per (workspace, agent, day) key
    let mut counts: HashMap<String, u64> = HashMap::with_capacity(events.len());
    let mut injection_counts: HashMap<String, u64> = HashMap::with_capacity(events.len());
    let mut key_buf = String::with_capacity(128);
    for ev in events {
        if !(200..300).contains(&ev.status) {
            continue;
        }

        if ev.injected {
            key_buf.clear();
            let _ = write!(
                key_buf,
                "api:injections:{}:{}:{}:{}",
                ev.org_id, ev.workspace_id, ev.session_id, today
            );
            *injection_counts.entry(key_buf.clone()).or_default() += 1;
        }
        key_buf.clear();
        let _ = write!(
            key_buf,
            "api:requests:{}:{}:{}:{}",
            ev.org_id, ev.workspace_id, ev.session_id, today
        );
        *counts.entry(key_buf.clone()).or_default() += 1;
    }

    if counts.is_empty() && injection_counts.is_empty() {
        return;
    }

    let all_counts = counts.into_iter().chain(injection_counts);

    let futs: Vec<_> = all_counts
        .map(|(key, amount)| {
            let cache = Arc::clone(&ctx.cache);
            async move {
                if cache
                    .incrby(&key, amount, REDIS_REQUEST_TTL_SECS)
                    .await
                    .is_none()
                {
                    warn!(key = %cache::loggable_key(&key), "redis credit counter increment failed");
                }
            }
        })
        .collect();

    stream::iter(futs)
        .buffer_unordered(REDIS_FLUSH_CONCURRENCY)
        .for_each(|()| async {})
        .await;
}

// ── Helpers ──────────────────────────────────────────────────────────────

fn today_utc() -> String {
    let now = time::OffsetDateTime::now_utc();
    format!(
        "{:04}-{:02}-{:02}",
        now.year(),
        now.month() as u8,
        now.day()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_event() -> RequestEvent {
        RequestEvent {
            org_id: "org1".into(),
            workspace_id: "p1".into(),
            session_id: "session_1".into(),
            session_name: "test".into(),
            method: "POST".into(),
            host: "api.anthropic.com".into(),
            path: "/v1/messages".into(),
            provider: "anthropic".into(),
            status: 200,
            latency_ms: 100,
            injection_count: 1,
            timestamp: "2026-01-01T00:00:00Z".into(),
            injected: true,
            decision: crate::core::RequestDecision::Allowed,
            connection_label: None,
            existing_log_id: None,
            log_id: None,
            matched_rule: None,
            statement: None,
            service_refs: Vec::new(),
            credential_unavailable: false,
        }
    }

    /// A database row's statement rides in `extra_data` even on a plain
    /// allow (nothing else would put it there), and never reaches analytics.
    #[test]
    fn a_statement_is_logged_but_never_sent_to_analytics() {
        let mut ev = base_event();
        ev.statement = Some("SELECT * FROM orders WHERE id = $1".into());
        let extra: serde_json::Value =
            serde_json::from_str(&serialize_extra_data(&ev).expect("extra data")).unwrap();
        assert_eq!(extra["statement"], "SELECT * FROM orders WHERE id = $1");
        let batch = build_injection_batch(&[ev], "test", "0.0.0");
        assert!(!batch[0].to_string().contains("orders"));
    }

    // The one build choice in this module, both answers: injected and
    // non-allowed events are logged always; un-injected allowed model
    // traffic is a row only with `keeps_model_calls` (spend visibility),
    // without it the narrower audit stays. Pinned per answer so a filter
    // change is a loud decision, not a silent audit-surface shift.
    #[test]
    fn keeps_event_logs_model_passthrough_only_when_asked() {
        let mut llm_passthrough = base_event();
        llm_passthrough.injected = false; // allowed + un-injected + LLM provider
        assert!(keeps_event(&llm_passthrough, true));
        assert!(!keeps_event(&llm_passthrough, false));

        let mut non_llm_passthrough = base_event();
        non_llm_passthrough.injected = false;
        non_llm_passthrough.provider = "github".into();
        assert!(!keeps_event(&non_llm_passthrough, true));

        // Injected, and blocked, events are audit rows with either answer.
        assert!(keeps_event(&base_event(), false));
        let mut blocked = base_event();
        blocked.injected = false;
        blocked.decision = crate::core::RequestDecision::Blocked {
            rule_name: "r".into(),
        };
        assert!(keeps_event(&blocked, false));
    }

    /// A gateway guidance answer (the agent hit the wrong Salesforce host)
    /// is un-injected and not a block. As `Allowed` it was silently dropped
    /// and the failure never reached the activity feed. It must persist in
    /// every edition, and say which guidance the agent got.
    #[test]
    fn guidance_answers_are_persisted_and_labelled() {
        let mut ev = base_event();
        ev.injected = false;
        ev.provider = "salesforce".into();
        ev.decision = crate::core::RequestDecision::NeedsConnection {
            error: "service_host_mismatch".into(),
        };
        assert!(keeps_event(&ev, true));
        assert!(keeps_event(&ev, false));
        let extra: serde_json::Value =
            serde_json::from_str(&serialize_extra_data(&ev).expect("extra data")).unwrap();
        assert_eq!(extra["decision"], "needs_connection");
        assert_eq!(extra["guidance_error"], "service_host_mismatch");
    }

    /// A held request's row says which card the approver saw, so the
    /// fallback rate can be tracked.
    #[test]
    fn pending_approvals_record_the_card_kind() {
        for (generic_card, want) in [(true, "generic"), (false, "dedicated")] {
            let mut ev = base_event();
            ev.decision = crate::core::RequestDecision::ApprovalPending {
                approval_id: "ap1".into(),
                triggered_at: "t".into(),
                generic_card,
            };
            let extra: serde_json::Value =
                serde_json::from_str(&serialize_extra_data(&ev).expect("extra data")).unwrap();
            assert_eq!(extra["card"], want);
        }
    }

    /// A destination-guard refusal is un-injected (nothing was dialed) and
    /// must still persist as a block in every edition, attributed to the
    /// guard so the feed's "Blocked by" slot explains the 403.
    #[test]
    fn destination_refusals_are_persisted_as_guard_blocks() {
        let mut ev = base_event();
        ev.injected = false;
        ev.provider = "10.0.0.5".into();
        ev.decision = crate::core::RequestDecision::DestinationRefused;
        assert!(keeps_event(&ev, true));
        assert!(keeps_event(&ev, false));
        let extra: serde_json::Value =
            serde_json::from_str(&serialize_extra_data(&ev).expect("extra data")).unwrap();
        assert_eq!(extra["decision"], "blocked");
        assert_eq!(extra["blocked_by_rule"], DESTINATION_GUARD_RULE_NAME);
    }

    /// A cleartext refusal is un-injected and must still persist as a
    /// block, attributed to the fixed "Plain HTTP" label. Its keep is not
    /// edition-gated (any non-Allowed decision persists).
    #[test]
    fn cleartext_refusals_are_persisted_as_guard_blocks() {
        let mut ev = base_event();
        ev.injected = false;
        ev.decision = crate::core::RequestDecision::CleartextRefused;
        assert!(keeps_event(&ev, false));
        let extra: serde_json::Value =
            serde_json::from_str(&serialize_extra_data(&ev).expect("extra data")).unwrap();
        assert_eq!(extra["decision"], "blocked");
        assert_eq!(extra["blocked_by_rule"], CLEARTEXT_GUARD_RULE_NAME);
        assert_eq!(CLEARTEXT_GUARD_RULE_NAME, "Plain HTTP");
    }

    /// An open-lane tunnel is un-injected and allowed, which is exactly the
    /// shape `keeps_event` drops; its own variant is what keeps the row, in
    /// both editions, carrying the byte counts the feed shows in place of a
    /// URL. MUTATION-PROOF: fold `Tunneled` into `Allowed` and the keep
    /// assertions fail.
    #[test]
    fn tunnels_are_persisted_with_their_byte_counts() {
        let mut ev = base_event();
        ev.injected = false;
        ev.method = "CONNECT".into();
        ev.decision = crate::core::RequestDecision::Tunneled {
            bytes_up: 1_234,
            bytes_down: 56_789,
        };
        assert!(keeps_event(&ev, true));
        assert!(keeps_event(&ev, false));
        let extra: serde_json::Value =
            serde_json::from_str(&serialize_extra_data(&ev).expect("extra data")).unwrap();
        assert_eq!(extra["decision"], "tunneled");
        assert_eq!(extra["bytes_up"], 1_234);
        assert_eq!(extra["bytes_down"], 56_789);
    }

    #[test]
    fn injection_batch_skips_non_injected_events() {
        let mut ev = base_event();
        ev.injected = false;
        assert!(build_injection_batch(&[ev], "test", "0.0.0").is_empty());
    }

    #[test]
    fn injection_batch_carries_the_event_shape() {
        let batch = build_injection_batch(&[base_event()], "test", "0.0.0");
        assert_eq!(batch.len(), 1);
        let e = &batch[0];
        assert_eq!(e["event"], "injection");
        assert_eq!(e["distinct_id"], "p1");
        assert_eq!(e["properties"]["injection_count"], 1);
        assert_eq!(e["properties"]["environment"], "test");
        assert_eq!(e["properties"]["gateway_version"], "0.0.0");
    }

    /// The empty-batch guard, pinned at the wire: PostHog rejects
    /// `"batch": []` with 400 "request holds no event", so a window with no
    /// injected events must never POST. Deleting the guard makes the first
    /// assertion fail; the second is the positive control proving the
    /// listener actually observes real flushes.
    #[tokio::test]
    async fn empty_batch_never_posts_and_injected_batch_does() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_bg = Arc::clone(&hits);
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    return;
                };
                hits_bg.fetch_add(1, Ordering::SeqCst);
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = [0u8; 8192];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: 0\r\n\r\n")
                    .await;
            }
        });

        let ctx = FlushContext {
            pool: sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://unused:unused@127.0.0.1:9/unused")
                .expect("lazy pool"),
            cache: cache::in_memory(),
            posthog_api_key: "phc_test".into(),
            posthog_url: format!("http://{addr}/batch"),
            environment: "test".into(),
            version: "0.0.0".into(),
            http_client: reqwest::Client::new(),
            keeps_model_calls: false,
        };

        let mut non_injected = base_event();
        non_injected.injected = false;
        flush_posthog(&ctx, &[non_injected]).await;
        assert_eq!(hits.load(Ordering::SeqCst), 0, "empty batch must not POST");

        flush_posthog(&ctx, &[base_event()]).await;
        assert_eq!(hits.load(Ordering::SeqCst), 1, "injected batch must POST");
    }

    #[test]
    fn serialize_extra_data_returns_none_when_no_extra() {
        assert!(serialize_extra_data(&base_event()).is_none());
    }

    #[test]
    fn serialize_extra_data_records_matched_rule_name_and_scope() {
        // A rule-decided ALLOW writes exactly the attribution pair and nothing
        // else: the name (display snapshot) and the scope (lets the API read
        // side redact ORG rule names for non-admin viewers).
        let mut event = base_event();
        event.matched_rule = Some(policy::MatchedRule {
            logical_id: "l1".into(),
            name: "Allow gmail".into(),
            scope: "organization".into(),
            always_allow_tool: None,
        });
        let extra = serialize_extra_data(&event).expect("extra data");
        let obj: serde_json::Value = serde_json::from_str(&extra).unwrap();
        assert_eq!(obj["matched_rule_name"], "Allow gmail");
        assert_eq!(obj["matched_rule_scope"], "organization");
        assert_eq!(obj.as_object().unwrap().len(), 2);
    }

    #[test]
    fn a_skipped_credential_is_one_flag_and_keeps_the_decision_words() {
        let mut event = base_event();
        event.credential_unavailable = true;
        let extra = serialize_extra_data(&event).expect("an allowed row still records it");
        let obj: serde_json::Value = serde_json::from_str(&extra).unwrap();
        assert_eq!(obj, serde_json::json!({ "credential_unavailable": true }));
        assert_eq!(event.decision.column(), "allowed");
        // Off, an allowed row writes no extra data at all, as before.
        event.credential_unavailable = false;
        assert!(serialize_extra_data(&event).is_none());
    }

    // ── the writer against a real Postgres ──────────────────────────────────

    /// Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB suites:
    /// skipped locally when unset, required in CI. `request_logs` has no
    /// foreign keys, so rows under a random workspace id need no fixtures;
    /// they are deleted at the end.
    async fn test_pool() -> Option<PgPool> {
        let Ok(url) = std::env::var("GATEWAY_TEST_DATABASE_URL") else {
            assert!(
                std::env::var("CI").is_err(),
                "GATEWAY_TEST_DATABASE_URL must be set in CI"
            );
            eprintln!("skipping: GATEWAY_TEST_DATABASE_URL unset");
            return None;
        };
        Some(
            PgPool::connect(&url)
                .await
                .expect("connect to test database"),
        )
    }

    #[tokio::test]
    async fn the_writer_binds_the_service_session_vault_and_decision_columns() {
        use crate::core::{RequestDecision, ServiceRef};
        let Some(pool) = test_pool().await else {
            return;
        };
        let workspace = format!("ws_{}", uuid::Uuid::new_v4());
        let injected_id = uuid::Uuid::new_v4().to_string();
        let blocked_id = uuid::Uuid::new_v4().to_string();
        let mut injected = base_event();
        injected.workspace_id = workspace.clone();
        injected.log_id = Some(injected_id.clone());
        injected.service_refs = vec![
            ServiceRef::secret("sec_1"),
            ServiceRef::app_connection("conn_1"),
        ];
        injected.session_id = "session_1".into();
        let mut blocked = base_event();
        blocked.workspace_id = workspace.clone();
        blocked.log_id = Some(blocked_id.clone());
        blocked.injected = false;
        blocked.decision = RequestDecision::Blocked {
            rule_name: "r".into(),
        };
        insert_batch(&pool, &[injected, blocked], false)
            .await
            .expect("insert");

        type Row = (
            Vec<String>,
            Option<String>,
            String,
            Option<String>,
            Option<Value>,
        );
        let read = |id: String| {
            let pool = pool.clone();
            async move {
                sqlx::query_as::<_, Row>(
                    "SELECT service_ids, agent_session_id, vault_id, decision, extra_data \
                     FROM request_logs WHERE id = $1",
                )
                .bind(id)
                .fetch_one(&pool)
                .await
                .expect("read")
            }
        };
        let first = read(injected_id.clone()).await;
        let second = read(blocked_id).await;
        // The GIN index answers "every request that used this service".
        let (by_service,): (i64,) = sqlx::query_as(
            "SELECT count(*) FROM request_logs WHERE vault_id = $1 AND service_ids @> ARRAY['conn_1']",
        )
        .bind(&workspace)
        .fetch_one(&pool)
        .await
        .expect("by service");

        // An approval's resolution updates its row: the decision word, and
        // the services it injected once approved.
        let mut resolved = base_event();
        resolved.existing_log_id = Some(injected_id.clone());
        resolved.service_refs = vec![ServiceRef::secret("sec_2")];
        resolved.decision = RequestDecision::ApprovalApproved {
            approval_id: "ap".into(),
            triggered_at: "t".into(),
            resolved_at: "t".into(),
            approved_by: None,
        };
        update_batch(&pool, &[resolved]).await;
        let updated = read(injected_id).await;

        sqlx::query("DELETE FROM request_logs WHERE vault_id = $1")
            .bind(&workspace)
            .execute(&pool)
            .await
            .expect("clean up");

        let (services, session, vault, decision, _) = &first;
        assert_eq!(services, &vec!["sec_1".to_string(), "conn_1".to_string()]);
        assert_eq!(session.as_deref(), Some("session_1"));
        // `vault_id` is the request's own vault, on every row.
        assert_eq!(vault, &workspace);
        assert_eq!(decision.as_deref(), Some("allowed"));
        let (services, _, _, decision, extra) = &second;
        assert!(services.is_empty());
        assert_eq!(decision.as_deref(), Some("blocked"));
        // The finer word stays in extra_data for its readers.
        assert_eq!(extra.as_ref().unwrap()["decision"], "blocked");
        assert_eq!(by_service, 1);
        assert_eq!(updated.0, vec!["sec_2".to_string()]);
        assert_eq!(updated.3.as_deref(), Some("approval"));
    }

    #[test]
    fn used_services_lists_each_service_once_with_its_organization() {
        use crate::core::ServiceRef;
        let mut a = base_event();
        a.service_refs = vec![ServiceRef::secret("s1"), ServiceRef::app_connection("c1")];
        let mut b = base_event();
        b.service_refs = vec![ServiceRef::secret("s1")];
        let mut other_org = base_event();
        other_org.org_id = "org2".into();
        other_org.service_refs = vec![ServiceRef::secret("s1")];
        let (ids, kinds, orgs) = used_services(&[a, b, other_org, base_event()]);
        assert_eq!(ids, vec!["s1", "c1", "s1"]);
        assert_eq!(kinds, vec!["secret", "app_connection", "secret"]);
        assert_eq!(orgs, vec!["org1", "org1", "org2"]);
        assert_eq!(used_services(&[base_event()]).0.len(), 0);
    }

    #[tokio::test]
    async fn last_used_is_written_at_most_hourly_and_only_in_the_requests_organization() {
        use crate::core::ServiceRef;
        let Some(pool) = test_pool().await else {
            return;
        };
        let n = uuid::Uuid::new_v4().simple().to_string();
        let (org, other_org) = (format!("org_{n}"), format!("org2_{n}"));
        let (ws, other_ws) = (format!("ws_{n}"), format!("ws2_{n}"));
        let (secret, conn, foreign) = (format!("s_{n}"), format!("c_{n}"), format!("f_{n}"));
        for (o, w) in [(&org, &ws), (&other_org, &other_ws)] {
            sqlx::query("INSERT INTO organizations (id, name, slug, created_at, updated_at) VALUES ($1, $1, $1, now(), now())")
                .bind(o).execute(&pool).await.expect("org");
            sqlx::query("INSERT INTO vaults (id, organization_id, created_at, updated_at) VALUES ($1, $2, now(), now())")
                .bind(w).bind(o).execute(&pool).await.expect("workspace");
        }
        for (id, w) in [(&secret, &ws), (&foreign, &other_ws)] {
            sqlx::query("INSERT INTO secrets (id, scope, vault_id, name, type, encrypted_value, host_pattern, updated_at) VALUES ($1, 'workspace', $2, $1, 'generic', 'x', 'a.example', now())")
                .bind(id).bind(w).execute(&pool).await.expect("secret");
        }
        sqlx::query("INSERT INTO app_connections (id, scope, vault_id, provider, updated_at) VALUES ($1, 'workspace', $2, 'github', now())")
            .bind(&conn).bind(&ws).execute(&pool).await.expect("connection");

        let mut used = base_event();
        used.org_id = org.clone();
        // The foreign id rides on a request of `org`: it must not be stamped.
        used.service_refs = vec![
            ServiceRef::secret(&secret),
            ServiceRef::app_connection(&conn),
            ServiceRef::secret(&foreign),
        ];
        let first = touch_last_used(&pool, std::slice::from_ref(&used))
            .await
            .expect("first");
        let second = touch_last_used(&pool, std::slice::from_ref(&used))
            .await
            .expect("second");
        let foreign_used: (bool,) =
            sqlx::query_as("SELECT last_used_at IS NOT NULL FROM secrets WHERE id = $1")
                .bind(&foreign)
                .fetch_one(&pool)
                .await
                .expect("read");
        // An hour later the service is stamped again.
        sqlx::query(
            "UPDATE secrets SET last_used_at = now() - interval '61 minutes' WHERE id = $1",
        )
        .bind(&secret)
        .execute(&pool)
        .await
        .expect("age");
        let later = touch_last_used(&pool, std::slice::from_ref(&used))
            .await
            .expect("later");

        sqlx::query("DELETE FROM secrets WHERE id = ANY($1)")
            .bind(vec![secret.clone(), foreign.clone()])
            .execute(&pool)
            .await
            .expect("clean");
        sqlx::query("DELETE FROM app_connections WHERE id = $1")
            .bind(&conn)
            .execute(&pool)
            .await
            .expect("clean");
        sqlx::query("DELETE FROM vaults WHERE id = ANY($1)")
            .bind(vec![ws.clone(), other_ws.clone()])
            .execute(&pool)
            .await
            .expect("clean");
        sqlx::query("DELETE FROM organizations WHERE id = ANY($1)")
            .bind(vec![org.clone(), other_org.clone()])
            .execute(&pool)
            .await
            .expect("clean");

        assert_eq!(
            first, 2,
            "the secret and the connection, not the foreign row"
        );
        assert_eq!(second, 0, "within the hour nothing is written again");
        assert!(!foreign_used.0);
        assert_eq!(later, 1);
    }
}

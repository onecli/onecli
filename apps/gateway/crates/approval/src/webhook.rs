//! Optional outbound webhook notifications for manual approval lifecycle events.
//!
//! When [`URL_SETTING`] (`GATEWAY_APPROVAL_WEBHOOK_URL`) is configured, the
//! gateway delivers non-blocking `POST` notifications whenever a request is
//! kept or held for manual approval (`approval.pending`) and whenever that
//! approval ends (`approval.resolved`). Decisions continue to flow through the
//! existing authenticated API (`PATCH /v2/approvals/{id}` with an
//! `approve`-scoped key).
//!
//! Security boundaries:
//! - Payloads carry the same sanitized fields as `GET /v2/approvals`, never
//!   request headers, raw request bodies, or credentials.
//! - Redirects are disabled so signed headers and payloads cannot be bounced
//!   to another host.
//! - Delivery failures are logged without the webhook URL and never block or
//!   fail-open a held or kept request.

use std::fmt;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use ring::hmac;
use serde_json::{json, Value};
use tokio::sync::Semaphore;
use tracing::warn;

use crate::{format_unix_ts, unix_now, PendingApproval};

/// Target URL (`http://` or `https://`) for approval lifecycle webhooks.
pub const URL_SETTING: &str = "GATEWAY_APPROVAL_WEBHOOK_URL";
/// Optional HMAC-SHA256 signing secret (at least [`MIN_SECRET_LENGTH`] chars).
pub const SECRET_SETTING: &str = "GATEWAY_APPROVAL_WEBHOOK_SECRET";
/// Optional per-delivery HTTP timeout in seconds (`1..=30`, default `5`).
pub const TIMEOUT_SETTING: &str = "GATEWAY_APPROVAL_WEBHOOK_TIMEOUT_SECS";
/// Optional PEM CA certificate bundle for private/internal HTTPS endpoints.
pub const CA_CERT_SETTING: &str = "GATEWAY_APPROVAL_WEBHOOK_CA_CERT";

pub const DEFAULT_TIMEOUT_SECS: u64 = 5;
pub const MIN_TIMEOUT_SECS: u64 = 1;
pub const MAX_TIMEOUT_SECS: u64 = 30;
pub const MIN_SECRET_LENGTH: usize = 32;

const MAX_IN_FLIGHT: usize = 32;
const DETAILS_MAX: usize = 50;
const DETAIL_LABEL_MAX: usize = 120;
const DETAIL_TEXT_MAX: usize = 3000;
const RECORD_TEXT_MAX: usize = 50_000;

/// How a pending approval ended, as reported in `approval.resolved`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolvedOutcome {
    Approved,
    Denied,
    Expired,
    Withdrawn,
    ShuttingDown,
    Cancelled,
}

impl ResolvedOutcome {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Approved => "approved",
            Self::Denied => "denied",
            Self::Expired => "expired",
            Self::Withdrawn => "withdrawn",
            Self::ShuttingDown => "shutting_down",
            Self::Cancelled => "cancelled",
        }
    }

    /// Map a settled kept call's outcome to the webhook's resolved outcome.
    #[must_use]
    pub const fn from_kept_outcome(outcome: crate::kept::Outcome) -> Self {
        match outcome {
            crate::kept::Outcome::Answered
            | crate::kept::Outcome::Unknown
            | crate::kept::Outcome::CommandApproved => Self::Approved,
            crate::kept::Outcome::Denied => Self::Denied,
            crate::kept::Outcome::Expired => Self::Expired,
            crate::kept::Outcome::Cancelled => Self::Cancelled,
        }
    }
}

/// Validated startup configuration for outbound approval webhooks.
#[derive(Clone, PartialEq, Eq)]
pub struct WebhookConfig {
    pub url: String,
    pub host_label: String,
    pub secret: Option<String>,
    pub timeout: Duration,
    pub ca_cert_path: Option<PathBuf>,
}

impl fmt::Debug for WebhookConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebhookConfig")
            .field("host_label", &self.host_label)
            .field("signed", &self.secret.is_some())
            .field("timeout", &self.timeout)
            .field("ca_cert_path", &self.ca_cert_path)
            .finish()
    }
}

impl WebhookConfig {
    /// Parse webhook settings from process environment variables.
    pub fn from_env() -> Result<Option<Self>, String> {
        Self::from_env_values(
            std::env::var(URL_SETTING).ok().as_deref(),
            std::env::var(SECRET_SETTING).ok().as_deref(),
            std::env::var(TIMEOUT_SETTING).ok().as_deref(),
            std::env::var(CA_CERT_SETTING).ok().as_deref(),
        )
    }

    /// Pure parser taking raw env values so tests never mutate process env.
    pub fn from_env_values(
        url: Option<&str>,
        secret: Option<&str>,
        timeout: Option<&str>,
        ca_cert: Option<&str>,
    ) -> Result<Option<Self>, String> {
        let Some(raw_url) = url.map(str::trim).filter(|v| !v.is_empty()) else {
            return Ok(None);
        };
        let parsed = reqwest::Url::parse(raw_url)
            .map_err(|_| format!("{URL_SETTING} must be a valid http:// or https:// URL"))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(format!("{URL_SETTING} must use http:// or https://"));
        }
        let Some(host) = parsed.host_str() else {
            return Err(format!("{URL_SETTING} must include a host"));
        };
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(format!(
                "{URL_SETTING} must not include embedded credentials; use {SECRET_SETTING} instead"
            ));
        }
        let host_label = match parsed.port() {
            Some(port) => format!("{}://{host}:{port}", parsed.scheme()),
            None => format!("{}://{host}", parsed.scheme()),
        };

        let secret = match secret.map(str::trim).filter(|v| !v.is_empty()) {
            None => None,
            Some(s) if s.chars().count() < MIN_SECRET_LENGTH => {
                return Err(format!(
                    "{SECRET_SETTING} must be at least {MIN_SECRET_LENGTH} characters"
                ));
            }
            Some(s) => Some(s.to_string()),
        };

        let timeout_secs = match timeout.map(str::trim).filter(|v| !v.is_empty()) {
            None => DEFAULT_TIMEOUT_SECS,
            Some(raw) => {
                let parsed_secs: u64 = raw.parse().map_err(|_| {
                    format!(
                        "{TIMEOUT_SETTING} must be a whole number of seconds between {MIN_TIMEOUT_SECS} and {MAX_TIMEOUT_SECS}"
                    )
                })?;
                if !(MIN_TIMEOUT_SECS..=MAX_TIMEOUT_SECS).contains(&parsed_secs) {
                    return Err(format!(
                        "{TIMEOUT_SETTING} must be between {MIN_TIMEOUT_SECS} and {MAX_TIMEOUT_SECS} seconds"
                    ));
                }
                parsed_secs
            }
        };

        let ca_cert_path = ca_cert
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);

        Ok(Some(Self {
            url: parsed.to_string(),
            host_label,
            secret,
            timeout: Duration::from_secs(timeout_secs),
            ca_cert_path,
        }))
    }
}

/// Non-blocking outbound webhook dispatcher for approval events.
pub struct ApprovalWebhook {
    client: reqwest::Client,
    url: String,
    host_label: String,
    secret: Option<String>,
    timeout: Duration,
    permits: Arc<Semaphore>,
}

impl fmt::Debug for ApprovalWebhook {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ApprovalWebhook")
            .field("host_label", &self.host_label)
            .field("signed", &self.secret.is_some())
            .field("timeout", &self.timeout)
            .finish()
    }
}

fn format_delivery_error(err: reqwest::Error) -> String {
    err.without_url().to_string()
}

impl ApprovalWebhook {
    /// Build the HTTP client, eagerly validating any configured CA bundle.
    pub async fn build(config: WebhookConfig) -> Result<Self, String> {
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(config.timeout)
            .connect_timeout(config.timeout.min(Duration::from_secs(3)))
            .user_agent("onecli-gateway")
            .no_proxy();

        if let Some(path) = &config.ca_cert_path {
            let pem = tokio::fs::read(path).await.map_err(|e| {
                format!(
                    "{CA_CERT_SETTING} could not be read ({}): {e}",
                    path.display()
                )
            })?;
            let certs = reqwest::Certificate::from_pem_bundle(&pem).map_err(|e| {
                format!(
                    "{CA_CERT_SETTING} is not a valid PEM certificate bundle ({}): {e}",
                    path.display()
                )
            })?;
            if certs.is_empty() {
                return Err(format!(
                    "{CA_CERT_SETTING} contained no certificates ({})",
                    path.display()
                ));
            }
            for cert in certs {
                builder = builder.add_root_certificate(cert);
            }
        }

        let client = builder
            .build()
            .map_err(|e| format!("failed to build approval webhook HTTP client: {e}"))?;

        Ok(Self {
            client,
            url: config.url,
            host_label: config.host_label,
            secret: config.secret,
            timeout: config.timeout,
            permits: Arc::new(Semaphore::new(MAX_IN_FLIGHT)),
        })
    }

    #[must_use]
    pub fn target_origin(&self) -> &str {
        &self.host_label
    }

    #[must_use]
    pub fn is_signed(&self) -> bool {
        self.secret.is_some()
    }

    #[must_use]
    pub fn timeout_secs(&self) -> u64 {
        self.timeout.as_secs()
    }

    /// Fire an `approval.pending` event asynchronously without blocking the caller.
    pub fn send_pending(&self, approval: &PendingApproval) {
        self.spawn_delivery("approval.pending", approval.id.as_str(), || {
            pending_payload(approval)
        });
    }

    /// Fire an `approval.resolved` event asynchronously without blocking the caller.
    pub fn send_resolved(&self, id: &str, workspace_id: &str, outcome: ResolvedOutcome) {
        self.spawn_delivery("approval.resolved", id, || {
            resolved_payload(id, workspace_id, outcome, unix_now())
        });
    }

    fn spawn_delivery(
        &self,
        event: &'static str,
        approval_id: &str,
        build_payload: impl FnOnce() -> Value,
    ) {
        let Ok(permit) = Arc::clone(&self.permits).try_acquire_owned() else {
            warn!(
                event,
                approval_id = %approval_id,
                target = %self.host_label,
                "approval webhook queue saturated; dropping notification"
            );
            return;
        };
        let payload = build_payload();
        let Ok(body) = serde_json::to_vec(&payload) else {
            warn!(
                event,
                approval_id = %approval_id,
                "failed to serialize approval webhook payload"
            );
            return;
        };
        // Acquire the shutdown drain guard synchronously before spawning so
        // `shutdown::drain_connections` waits for in-flight deliveries (such as
        // `shutting_down` notifications) without racing task startup.
        let shutdown_guard = shutdown::task_guard();
        let approval_id = approval_id.to_string();
        let client = self.client.clone();
        let url = self.url.clone();
        let host_label = self.host_label.clone();
        let secret = self.secret.clone();

        tokio::spawn(async move {
            let _permit = permit;
            let _shutdown_guard = shutdown_guard;
            let delivery_id = uuid::Uuid::new_v4().to_string();
            let timestamp = unix_now();
            let mut req = client
                .post(&url)
                .header("Content-Type", "application/json")
                .header("X-OneCLI-Event", event)
                .header("X-OneCLI-Delivery", &delivery_id)
                .header("X-OneCLI-Timestamp", timestamp.to_string());

            if let Some(secret) = secret.as_deref() {
                req = req.header("X-OneCLI-Signature", sign_payload(secret, timestamp, &body));
            }

            match req.body(body).send().await {
                Ok(resp) if resp.status().is_success() => {}
                Ok(resp) => {
                    warn!(
                        event,
                        approval_id = %approval_id,
                        target = %host_label,
                        status = resp.status().as_u16(),
                        "approval webhook returned non-2xx status"
                    );
                }
                Err(err) => {
                    warn!(
                        event,
                        approval_id = %approval_id,
                        target = %host_label,
                        error = %format_delivery_error(err),
                        "approval webhook delivery failed"
                    );
                }
            }
        });
    }
}

static WEBHOOK: OnceLock<Arc<ApprovalWebhook>> = OnceLock::new();

#[cfg(any(test, feature = "test-support"))]
static TEST_WEBHOOKS: OnceLock<dashmap::DashMap<String, Arc<ApprovalWebhook>>> = OnceLock::new();

#[cfg(any(test, feature = "test-support"))]
fn test_webhooks() -> &'static dashmap::DashMap<String, Arc<ApprovalWebhook>> {
    TEST_WEBHOOKS.get_or_init(dashmap::DashMap::new)
}

/// Test-only guard that registers an [`ApprovalWebhook`] for one workspace id
/// and unregisters it on drop so parallel tests never collide.
#[cfg(any(test, feature = "test-support"))]
pub struct ScopedTestWebhook {
    workspace_id: String,
}

#[cfg(any(test, feature = "test-support"))]
impl ScopedTestWebhook {
    /// Register `webhook` for `workspace_id` until the returned guard drops.
    pub fn register(workspace_id: impl Into<String>, webhook: ApprovalWebhook) -> Self {
        let workspace_id = workspace_id.into();
        test_webhooks().insert(workspace_id.clone(), Arc::new(webhook));
        Self { workspace_id }
    }
}

#[cfg(any(test, feature = "test-support"))]
impl Drop for ScopedTestWebhook {
    fn drop(&mut self) {
        test_webhooks().remove(&self.workspace_id);
    }
}

/// Install the process-wide approval webhook dispatcher. Called once at startup.
pub fn install(webhook: ApprovalWebhook) {
    if WEBHOOK.set(Arc::new(webhook)).is_err() {
        panic!("approval webhook installed twice");
    }
}

fn active_webhook(workspace_id: &str) -> Option<Arc<ApprovalWebhook>> {
    #[cfg(any(test, feature = "test-support"))]
    if let Some(webhook) = test_webhooks().get(workspace_id) {
        return Some(Arc::clone(webhook.value()));
    }
    #[cfg(not(any(test, feature = "test-support")))]
    let _ = workspace_id;
    WEBHOOK.get().cloned()
}

/// Emit `approval.pending` if a webhook is configured.
pub fn notify_pending(approval: &PendingApproval) {
    if let Some(webhook) = active_webhook(&approval.workspace_id) {
        webhook.send_pending(approval);
    }
}

/// Emit `approval.resolved` if a webhook is configured.
pub fn notify_resolved(id: &str, workspace_id: &str, outcome: ResolvedOutcome) {
    if let Some(webhook) = active_webhook(workspace_id) {
        webhook.send_resolved(id, workspace_id, outcome);
    }
}

/// Compute `sha256=<hex>` HMAC-SHA256 over `"{timestamp}.{raw_body}"`.
#[must_use]
pub fn sign_payload(secret: &str, timestamp: u64, body: &[u8]) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let mut ctx = hmac::Context::with_key(&key);
    ctx.update(timestamp.to_string().as_bytes());
    ctx.update(b".");
    ctx.update(body);
    let tag = ctx.sign();
    format!("sha256={}", hex::encode(tag.as_ref()))
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let kept: String = text.chars().take(max_chars).collect();
    format!("{kept}… ({} more characters not shown)", count - max_chars)
}

fn bulk_field_text(
    bulk: &summary::bulk::BulkChange,
    row: &summary::bulk::BulkRow,
    field_idx: usize,
) -> Option<String> {
    let old = if bulk.old_values_read {
        row.old
            .get(field_idx)
            .and_then(|v| v.as_deref())
            .filter(|s| !s.trim().is_empty())
    } else {
        None
    };
    if matches!(bulk.kind, summary::bulk::BulkKind::Delete) {
        return old.map(str::to_string);
    }
    let next = row.new.get(field_idx).and_then(|v| v.as_deref())?;
    if matches!(bulk.kind, summary::bulk::BulkKind::Create) {
        return Some(if next.trim().is_empty() {
            "(empty)".to_string()
        } else {
            next.to_string()
        });
    }
    let after = if next.trim().is_empty() {
        "(cleared)"
    } else {
        next
    };
    Some(match old {
        None => after.to_string(),
        Some(prev) if prev == next => format!("{next} (unchanged)"),
        Some(prev) => format!("{prev} → {after}"),
    })
}

fn bulk_record_pairs(
    bulk: &summary::bulk::BulkChange,
    row: &summary::bulk::BulkRow,
) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    if !matches!(bulk.kind, summary::bulk::BulkKind::Create) && !row.id.is_empty() {
        pairs.push(("Record ID".to_string(), row.id.clone()));
    }
    for (ctx_idx, column) in bulk.context.iter().enumerate() {
        if let Some(value) = row
            .context
            .get(ctx_idx)
            .and_then(|v| v.as_deref())
            .filter(|s| !s.is_empty())
        {
            pairs.push((column.label.clone(), value.to_string()));
        }
    }
    for (field_idx, field) in bulk.fields.iter().enumerate() {
        if let Some(text) = bulk_field_text(bulk, row, field_idx) {
            pairs.push((field.label.clone(), text));
        }
    }
    pairs
}

fn bulk_record_rows(bulk: &summary::bulk::BulkChange) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if let [only] = bulk.rows.as_slice() {
        if !matches!(bulk.kind, summary::bulk::BulkKind::Create) {
            if let Some(name) = only
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.push((bulk.object_label.clone(), name.to_string()));
            }
        }
        out.extend(bulk_record_pairs(bulk, only));
    } else {
        let cap = summary::bulk::MAX_BULK_ROWS;
        for (idx, row) in bulk.rows.iter().take(cap).enumerate() {
            let label = row
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("{} {}", bulk.object_label, idx + 1));
            let text = bulk_record_pairs(bulk, row)
                .into_iter()
                .map(|(k, v)| format!("{k}: {v}"))
                .collect::<Vec<_>>()
                .join("\n");
            out.push((label, text));
        }
        if bulk.rows.len() > cap {
            out.push((
                "Not shown".to_string(),
                format!("{} more records", bulk.rows.len() - cap),
            ));
        }
    }
    if !bulk.hidden_fields.is_empty() {
        out.push(("Also sets".to_string(), bulk.hidden_fields.join(", ")));
    }
    out
}

fn summary_details(summary: Option<&summary::ApprovalSummary>) -> Vec<Value> {
    let Some(summary) = summary else {
        return Vec::new();
    };
    if let Some(bulk) = &summary.bulk {
        return bulk_record_rows(bulk)
            .into_iter()
            .map(|(label, value)| {
                json!({
                    "label": truncate_chars(&label, DETAIL_LABEL_MAX),
                    "text": truncate_chars(&value, RECORD_TEXT_MAX),
                })
            })
            .collect();
    }

    summary
        .details
        .iter()
        .take(DETAILS_MAX)
        .map(|d| {
            json!({
                "label": truncate_chars(&d.label, DETAIL_LABEL_MAX),
                "text": truncate_chars(&d.value, DETAIL_TEXT_MAX),
            })
        })
        .collect()
}

/// Sanitized `approval.pending` webhook body, matching `GET /v2/approvals`.
/// Never carries request headers, raw bodies, or credentials.
#[must_use]
pub fn pending_payload(approval: &PendingApproval) -> Value {
    let service_id = approval
        .always_allow_tool
        .as_ref()
        .map(|t| t.service_id.as_str());
    let tool = approval
        .always_allow_tool
        .as_ref()
        .map(|t| t.tool_id.as_str());
    let command = approval
        .command
        .as_ref()
        .map(|c| summary::mask_urls(&c.text));
    let command_only = approval.kept.as_ref().is_some_and(|k| k.command_only);
    let command_reads_only = approval.command.as_ref().is_some_and(|c| c.reads);
    let action = approval.summary.as_ref().map(|s| s.action.as_str());
    let path = summary::mask_urls(&approval.path);
    let kept = approval.kept.is_some();
    let state = approval
        .kept
        .as_ref()
        .map_or("waiting", |k| k.state.as_str());
    let send_failure = approval
        .kept
        .as_ref()
        .filter(|k| k.unreachable)
        .map(|_| "unreachable");

    json!({
        "event": "approval.pending",
        "id": approval.id,
        "vaultId": approval.workspace_id,
        "sessionId": approval.session_id,
        "sessionName": approval.session_name,
        "app": approval.app,
        "serviceId": service_id,
        "tool": tool,
        "command": command,
        "commandOnly": command_only,
        "commandReadsOnly": command_reads_only,
        "request": {
            "method": approval.method,
            "host": approval.host,
            "path": path,
            "action": action,
            "details": summary_details(approval.summary.as_ref()),
        },
        "createdAt": format_unix_ts(approval.created_at),
        "expiresAt": format_unix_ts(approval.expires_at),
        "kept": kept,
        "state": state,
        "sendFailure": send_failure,
    })
}

/// Sanitized `approval.resolved` webhook body.
#[must_use]
pub fn resolved_payload(
    id: &str,
    workspace_id: &str,
    outcome: ResolvedOutcome,
    resolved_at: u64,
) -> Value {
    json!({
        "event": "approval.resolved",
        "id": id,
        "vaultId": workspace_id,
        "outcome": outcome.as_str(),
        "resolvedAt": format_unix_ts(resolved_at),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::sync::{mpsc, oneshot};

    use crate::hold::{hold, HoldOutcome, Rejection};
    use crate::{ApprovalDecision, DecisionOutcome};

    #[derive(Debug)]
    struct Captured {
        event: String,
        delivery: String,
        timestamp: String,
        signature: String,
        body: Vec<u8>,
    }

    fn sample_approval() -> PendingApproval {
        let mut headers = HashMap::new();
        headers.insert(
            "authorization".to_string(),
            "Bearer super-secret-token".to_string(),
        );
        let mut summary = summary::ApprovalSummary::new("Create issue");
        summary.details.push(summary::ApprovalDetail {
            label: "Title".to_string(),
            value: "Fix bug".to_string(),
            url: None,
        });
        PendingApproval {
            id: "apr_123".to_string(),
            organization_id: "org_1".to_string(),
            workspace_id: "ws_1".to_string(),
            session_id: "sess_1".to_string(),
            session_name: "Ari".to_string(),
            method: "POST".to_string(),
            scheme: "https".to_string(),
            host: "api.github.com".to_string(),
            path: "/repos/acme/app/issues".to_string(),
            headers,
            body_preview: Some("raw-body-preview-must-not-leak".to_string()),
            summary: Some(summary),
            raw_body: Some(crate::RawBody {
                text: "raw-body-must-not-leak".to_string(),
                truncated: false,
                binary: false,
                redacted: false,
            }),
            app: Some("github".to_string()),
            batch: None,
            rule_id: Some("rule_1".to_string()),
            always_allow_tool: Some(common::always_allow_tool::AlwaysAllowTool {
                service_id: "svc_1".to_string(),
                tool_id: "create_issue".to_string(),
            }),
            kept: None,
            command: None,
            created_at: 1_797_916_800,
            expires_at: 1_797_916_980,
        }
    }

    async fn spawn_capture_server() -> (
        std::net::SocketAddr,
        mpsc::Receiver<Captured>,
        tokio::task::JoinHandle<()>,
    ) {
        let (tx, rx) = mpsc::channel::<Captured>(16);
        let app = axum::Router::new().route(
            "/hook",
            axum::routing::post(
                move |headers: axum::http::HeaderMap, body: axum::body::Bytes| {
                    let tx = tx.clone();
                    async move {
                        let get = |name: &str| {
                            headers
                                .get(name)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or_default()
                                .to_string()
                        };
                        let _ = tx
                            .send(Captured {
                                event: get("x-onecli-event"),
                                delivery: get("x-onecli-delivery"),
                                timestamp: get("x-onecli-timestamp"),
                                signature: get("x-onecli-signature"),
                                body: body.to_vec(),
                            })
                            .await;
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
        (addr, rx, server)
    }

    fn verify_signature_independently(secret: &str, timestamp: &str, body: &[u8], header: &str) {
        let hex_sig = header
            .strip_prefix("sha256=")
            .expect("signature must start with sha256=");
        let tag = hex::decode(hex_sig).expect("signature must be valid lowercase hex");
        let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
        let mut msg = Vec::with_capacity(timestamp.len() + 1 + body.len());
        msg.extend_from_slice(timestamp.as_bytes());
        msg.push(b'.');
        msg.extend_from_slice(body);
        hmac::verify(&key, &msg, &tag).expect("independent HMAC-SHA256 verification failed");
    }

    #[test]
    fn config_unset_or_blank_disables_webhook() {
        assert_eq!(
            WebhookConfig::from_env_values(None, None, None, None).unwrap(),
            None
        );
        assert_eq!(
            WebhookConfig::from_env_values(Some("   "), Some("short"), Some("bad"), None).unwrap(),
            None
        );
    }

    #[test]
    fn config_rejects_bad_url_credentials_short_secret_and_bad_timeout() {
        assert!(
            WebhookConfig::from_env_values(Some("ftp://example.com"), None, None, None).is_err()
        );
        assert!(WebhookConfig::from_env_values(Some("not-a-url"), None, None, None).is_err());
        assert!(WebhookConfig::from_env_values(
            Some("https://user:pass@example.com/hook"),
            None,
            None,
            None
        )
        .is_err());

        let short_secret = "too-short-secret-value";
        let err = WebhookConfig::from_env_values(
            Some("https://hooks.example.com/onecli"),
            Some(short_secret),
            None,
            None,
        )
        .unwrap_err();
        assert!(
            !err.contains(short_secret),
            "error must never echo secret: {err}"
        );

        for bad_timeout in ["0", "31", "-1", "abc"] {
            assert!(
                WebhookConfig::from_env_values(
                    Some("https://hooks.example.com/onecli"),
                    None,
                    Some(bad_timeout),
                    None
                )
                .is_err(),
                "{bad_timeout}"
            );
        }
    }

    #[test]
    fn config_counts_secret_characters_not_utf8_bytes() {
        // 16 two-byte characters = 32 bytes, still fewer than 32 characters.
        let sixteen_chars = "é".repeat(16);
        assert_eq!(sixteen_chars.len(), 32);
        let err = WebhookConfig::from_env_values(
            Some("https://hooks.example.com/onecli"),
            Some(&sixteen_chars),
            None,
            None,
        )
        .unwrap_err();
        assert!(!err.contains(&sixteen_chars));

        let thirty_two_chars = "é".repeat(32);
        let cfg = WebhookConfig::from_env_values(
            Some("https://hooks.example.com/onecli"),
            Some(&thirty_two_chars),
            None,
            None,
        )
        .unwrap()
        .unwrap();
        assert_eq!(cfg.secret.as_deref(), Some(thirty_two_chars.as_str()));
    }

    #[test]
    fn config_accepts_valid_values_and_hides_secret_in_debug() {
        let secret = "a".repeat(32);
        let cfg = WebhookConfig::from_env_values(
            Some("https://hooks.example.com:8443/v1/onecli/webhook"),
            Some(&secret),
            Some("10"),
            None,
        )
        .unwrap()
        .unwrap();
        assert_eq!(cfg.host_label, "https://hooks.example.com:8443");
        assert_eq!(cfg.timeout, Duration::from_secs(10));
        let dbg = format!("{cfg:?}");
        assert!(!dbg.contains(&secret));
        assert!(!dbg.contains("/v1/onecli/webhook"));
    }

    #[test]
    fn pending_payload_redacts_headers_and_raw_bodies() {
        let payload = pending_payload(&sample_approval());
        let serialized = payload.to_string();
        assert!(!serialized.contains("super-secret-token"));
        assert!(!serialized.contains("raw-body-must-not-leak"));
        assert!(!serialized.contains("raw-body-preview-must-not-leak"));
        assert_eq!(payload["event"], "approval.pending");
        assert_eq!(payload["id"], "apr_123");
        assert_eq!(payload["vaultId"], "ws_1");
        assert_eq!(payload["sessionName"], "Ari");
        assert_eq!(payload["app"], "github");
        assert_eq!(payload["serviceId"], "svc_1");
        assert_eq!(payload["tool"], "create_issue");
        assert!(payload["command"].is_null());
        assert_eq!(payload["commandOnly"], false);
        assert_eq!(payload["commandReadsOnly"], false);
        assert_eq!(payload["kept"], false);
        assert_eq!(payload["state"], "waiting");
        assert!(payload["sendFailure"].is_null());
        assert_eq!(payload["request"]["method"], "POST");
        assert_eq!(payload["request"]["host"], "api.github.com");
        assert_eq!(payload["request"]["action"], "Create issue");
        assert_eq!(payload["request"]["details"][0]["label"], "Title");
        assert_eq!(payload["request"]["details"][0]["text"], "Fix bug");
    }

    #[test]
    fn pending_payload_includes_kept_and_command_fields_without_internal_metadata() {
        let mut approval = sample_approval();
        approval.kept = Some(crate::kept::Kept {
            fingerprint: "internal-fingerprint-must-not-leak".to_string(),
            state: crate::kept::KeptState::Waiting,
            log_id: "internal-log-id-must-not-leak".to_string(),
            triggered_at: "2026-12-24T00:00:00Z".to_string(),
            unreachable: true,
            command_only: true,
        });
        approval.command = Some(crate::command::Command {
            text: "curl https://ada:cmd-secret@api.example/v1?api_key=cmd-key&page=2".to_string(),
            exact: "internal-exact-digest-must-not-leak".to_string(),
            run: "internal-run-id-must-not-leak".to_string(),
            service: "internal-service-must-not-leak".to_string(),
            reads: true,
        });

        let payload = pending_payload(&approval);
        let serialized = payload.to_string();
        for forbidden in [
            "internal-fingerprint-must-not-leak",
            "internal-log-id-must-not-leak",
            "internal-exact-digest-must-not-leak",
            "internal-run-id-must-not-leak",
            "internal-service-must-not-leak",
            "cmd-secret",
            "cmd-key",
        ] {
            assert!(
                !serialized.contains(forbidden),
                "{forbidden} leaked in {serialized}"
            );
        }

        assert_eq!(payload["kept"], true);
        assert_eq!(payload["state"], "waiting");
        assert_eq!(payload["commandOnly"], true);
        assert_eq!(payload["commandReadsOnly"], true);
        assert_eq!(payload["sendFailure"], "unreachable");
        assert_eq!(
            payload["command"],
            "curl https://ada:***@api.example/v1?api_key=***&page=2"
        );
    }

    #[test]
    fn resolved_outcome_maps_all_kept_outcomes() {
        use crate::kept::Outcome;
        assert_eq!(
            ResolvedOutcome::from_kept_outcome(Outcome::Answered),
            ResolvedOutcome::Approved
        );
        assert_eq!(
            ResolvedOutcome::from_kept_outcome(Outcome::Unknown),
            ResolvedOutcome::Approved
        );
        assert_eq!(
            ResolvedOutcome::from_kept_outcome(Outcome::CommandApproved),
            ResolvedOutcome::Approved
        );
        assert_eq!(
            ResolvedOutcome::from_kept_outcome(Outcome::Denied),
            ResolvedOutcome::Denied
        );
        assert_eq!(
            ResolvedOutcome::from_kept_outcome(Outcome::Expired),
            ResolvedOutcome::Expired
        );
        assert_eq!(
            ResolvedOutcome::from_kept_outcome(Outcome::Cancelled),
            ResolvedOutcome::Cancelled
        );
    }

    #[test]
    fn pending_payload_masks_credential_query_params_and_keeps_safe_params() {
        let mut approval = sample_approval();
        approval.path =
            "/v1/items?access_token=super-secret&page=2&X-Amz-Signature=sig-val&access%5Fkey=ak-val"
                .to_string();
        let payload = pending_payload(&approval);
        let path = payload["request"]["path"].as_str().unwrap();
        assert_eq!(
            path,
            "/v1/items?access_token=***&page=2&X-Amz-Signature=***&access%5Fkey=***"
        );
        for leaked in ["super-secret", "sig-val", "ak-val"] {
            assert!(!path.contains(leaked), "{leaked} leaked in {path}");
        }
    }

    #[test]
    fn bulk_summary_details_match_single_record_update_and_create() {
        // Single-record update: object name, Record ID, context, fields, hidden_fields.
        let mut update_summary = summary::ApprovalSummary::new("Update Opportunity Big deal");
        update_summary.bulk = Some(summary::bulk::BulkChange {
            kind: summary::bulk::BulkKind::Update,
            object: "Opportunity".into(),
            object_label: "Opportunity".into(),
            fields: vec![
                summary::bulk::BulkField {
                    api: "Amount".into(),
                    label: "Amount".into(),
                },
                summary::bulk::BulkField {
                    api: "StageName".into(),
                    label: "Stage".into(),
                },
            ],
            rows: vec![summary::bulk::BulkRow {
                id: "006A".into(),
                name: Some("Big deal".into()),
                url: None,
                new: vec![Some("900".into()), Some("Closed".into())],
                old: vec![Some("100".into()), Some("Closed".into())],
                ops: Vec::new(),
                op: None,
                context: vec![Some("Acme".into())],
            }],
            old_values_read: true,
            hidden_fields: vec!["Description".into(), "Owner".into()],
            context: vec![summary::bulk::BulkField {
                api: "Account".into(),
                label: "Account".into(),
            }],
        });

        assert_eq!(
            summary_details(Some(&update_summary)),
            vec![
                json!({ "label": "Opportunity", "text": "Big deal" }),
                json!({ "label": "Record ID", "text": "006A" }),
                json!({ "label": "Account", "text": "Acme" }),
                json!({ "label": "Amount", "text": "100 → 900" }),
                json!({ "label": "Stage", "text": "Closed (unchanged)" }),
                json!({ "label": "Also sets", "text": "Description, Owner" }),
            ]
        );

        // Single-record create: omits object name and Record ID, shows (empty) for blank.
        let mut create_summary = summary::ApprovalSummary::new("Create Contact");
        create_summary.bulk = Some(summary::bulk::BulkChange {
            kind: summary::bulk::BulkKind::Create,
            object: "Contact".into(),
            object_label: "Contact".into(),
            fields: vec![
                summary::bulk::BulkField {
                    api: "LastName".into(),
                    label: "Last name".into(),
                },
                summary::bulk::BulkField {
                    api: "Title".into(),
                    label: "Title".into(),
                },
            ],
            rows: vec![summary::bulk::BulkRow {
                id: "1".into(),
                name: Some("Hopper".into()),
                url: None,
                new: vec![Some("Hopper".into()), Some("   ".into())],
                old: Vec::new(),
                ops: Vec::new(),
                op: None,
                context: Vec::new(),
            }],
            old_values_read: false,
            hidden_fields: Vec::new(),
            context: Vec::new(),
        });

        assert_eq!(
            summary_details(Some(&create_summary)),
            vec![
                json!({ "label": "Last name", "text": "Hopper" }),
                json!({ "label": "Title", "text": "(empty)" }),
            ]
        );
    }

    #[test]
    fn bulk_summary_details_match_multi_record_context_cap_and_hidden_fields() {
        let mut multi = summary::ApprovalSummary::new("Update 2 Contacts");
        multi.bulk = Some(summary::bulk::BulkChange {
            kind: summary::bulk::BulkKind::Update,
            object: "Contact".into(),
            object_label: "Contact".into(),
            fields: vec![
                summary::bulk::BulkField {
                    api: "MailingCountry".into(),
                    label: "Mailing country".into(),
                },
                summary::bulk::BulkField {
                    api: "Phone".into(),
                    label: "Phone".into(),
                },
            ],
            rows: vec![
                summary::bulk::BulkRow {
                    id: "003A".into(),
                    name: Some("Ada Lovelace".into()),
                    url: None,
                    new: vec![Some("Canada".into()), Some(String::new())],
                    old: vec![Some("France".into()), Some("555".into())],
                    ops: Vec::new(),
                    op: None,
                    context: vec![Some("Acme".into())],
                },
                summary::bulk::BulkRow {
                    id: "003B".into(),
                    name: None,
                    url: None,
                    new: vec![Some("Canada".into()), Some("556".into())],
                    old: vec![Some("Canada".into()), None],
                    ops: Vec::new(),
                    op: None,
                    context: Vec::new(),
                },
            ],
            old_values_read: true,
            hidden_fields: vec!["Fax".into(), "Department".into()],
            context: vec![summary::bulk::BulkField {
                api: "Account".into(),
                label: "Account".into(),
            }],
        });

        assert_eq!(
            summary_details(Some(&multi)),
            vec![
                json!({
                    "label": "Ada Lovelace",
                    "text": "Record ID: 003A\nAccount: Acme\nMailing country: France → Canada\nPhone: 555 → (cleared)",
                }),
                json!({
                    "label": "Contact 2",
                    "text": "Record ID: 003B\nMailing country: Canada (unchanged)\nPhone: 556",
                }),
                json!({
                    "label": "Also sets",
                    "text": "Fax, Department",
                }),
            ]
        );

        // Over MAX_BULK_ROWS (200): caps at 200, appends Not shown, then Also sets.
        let rows: Vec<_> = (1..=203)
            .map(|i| summary::bulk::BulkRow {
                id: i.to_string(),
                name: None,
                url: None,
                new: vec![Some("x".into())],
                old: Vec::new(),
                ops: Vec::new(),
                op: None,
                context: Vec::new(),
            })
            .collect();
        let mut capped = summary::ApprovalSummary::new("Create 203 Contacts");
        capped.bulk = Some(summary::bulk::BulkChange {
            kind: summary::bulk::BulkKind::Create,
            object: "Contact".into(),
            object_label: "Contact".into(),
            fields: vec![summary::bulk::BulkField {
                api: "Title".into(),
                label: "Title".into(),
            }],
            rows,
            old_values_read: false,
            hidden_fields: vec!["Fax".into(), "Department".into()],
            context: Vec::new(),
        });

        let details = summary_details(Some(&capped));
        assert_eq!(details.len(), summary::bulk::MAX_BULK_ROWS + 2);
        assert_eq!(
            details[details.len() - 2],
            json!({ "label": "Not shown", "text": "3 more records" })
        );
        assert_eq!(
            details[details.len() - 1],
            json!({ "label": "Also sets", "text": "Fax, Department" })
        );
    }

    #[test]
    fn resolved_payload_has_expected_shape() {
        let payload = resolved_payload("apr_123", "ws_1", ResolvedOutcome::Expired, 1_797_916_980);
        assert_eq!(payload["event"], "approval.resolved");
        assert_eq!(payload["id"], "apr_123");
        assert_eq!(payload["vaultId"], "ws_1");
        assert_eq!(payload["outcome"], "expired");
        assert!(payload["resolvedAt"].as_str().unwrap().ends_with('Z'));
    }

    #[test]
    fn sign_payload_matches_known_hmac_sha256_vector() {
        // Independently precomputed HMAC-SHA256 over:
        // `1700000000.{"event":"approval.pending","id":"apr_123"}`
        let secret = "0123456789abcdef0123456789abcdef";
        let body = br#"{"event":"approval.pending","id":"apr_123"}"#;
        assert_eq!(
            sign_payload(secret, 1_700_000_000, body),
            "sha256=5776e29752f06d3c75f3cf2beed752473ea0bf2c6ede2a88faf4a34559d119f7"
        );
    }

    #[tokio::test]
    async fn delivery_error_formatting_strips_url_secrets() {
        // Bind and drop a listener to guarantee a closed loopback port.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);

        let secret_path = "secret-path-token";
        let secret_query = "super-secret-webhook-token";
        let url = format!("http://{addr}/hooks/{secret_path}?token={secret_query}");
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap();
        let err = client.post(&url).send().await.unwrap_err();
        let raw = err.to_string();
        assert!(
            raw.contains(secret_query) && raw.contains(secret_path),
            "raw reqwest error should include the URL so this test proves stripping: {raw}"
        );
        let sanitized = format_delivery_error(err);
        assert!(
            !sanitized.contains(secret_query) && !sanitized.contains(secret_path),
            "sanitized error must not leak webhook URL tokens: {sanitized}"
        );
    }

    #[tokio::test]
    async fn build_rejects_missing_ca_cert_bundle_asynchronously() {
        let cfg = WebhookConfig::from_env_values(
            Some("https://hooks.example.com/onecli"),
            None,
            None,
            Some("/nonexistent/path/to/webhook-ca.pem"),
        )
        .unwrap()
        .unwrap();
        let err = ApprovalWebhook::build(cfg).await.unwrap_err();
        assert!(err.contains(CA_CERT_SETTING), "{err}");
    }

    #[tokio::test]
    async fn delivers_signed_pending_and_resolved_webhooks() {
        let (addr, mut rx, server) = spawn_capture_server().await;

        let secret = "0123456789abcdef0123456789abcdef";
        let cfg = WebhookConfig::from_env_values(
            Some(&format!("http://{addr}/hook")),
            Some(secret),
            Some("5"),
            None,
        )
        .unwrap()
        .unwrap();
        let webhook = ApprovalWebhook::build(cfg).await.unwrap();

        webhook.send_pending(&sample_approval());
        let first = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(first.event, "approval.pending");
        assert!(!first.delivery.is_empty());
        assert!(first.timestamp.parse::<u64>().is_ok());
        verify_signature_independently(secret, &first.timestamp, &first.body, &first.signature);
        let json_body: Value = serde_json::from_slice(&first.body).unwrap();
        assert_eq!(json_body["id"], "apr_123");
        assert_eq!(json_body["request"]["action"], "Create issue");

        webhook.send_resolved("apr_123", "ws_1", ResolvedOutcome::Approved);
        let second = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(second.event, "approval.resolved");
        assert!(second.timestamp.parse::<u64>().is_ok());
        verify_signature_independently(secret, &second.timestamp, &second.body, &second.signature);
        let json_body2: Value = serde_json::from_slice(&second.body).unwrap();
        assert_eq!(json_body2["outcome"], "approved");

        server.abort();
    }

    #[tokio::test]
    async fn saturated_permits_drop_without_building_payload_or_blocking() {
        let (addr, mut rx, server) = spawn_capture_server().await;
        let cfg = WebhookConfig::from_env_values(
            Some(&format!("http://{addr}/hook")),
            None,
            Some("5"),
            None,
        )
        .unwrap()
        .unwrap();
        let webhook = ApprovalWebhook::build(cfg).await.unwrap();

        let held = Arc::clone(&webhook.permits)
            .try_acquire_many_owned(MAX_IN_FLIGHT as u32)
            .expect("all permits available");

        let built = AtomicBool::new(false);
        webhook.spawn_delivery("approval.pending", "apr_drop", || {
            built.store(true, Ordering::SeqCst);
            json!({ "should": "not run" })
        });
        assert!(
            !built.load(Ordering::SeqCst),
            "payload builder must not run when all permits are held"
        );

        webhook.send_pending(&sample_approval());
        let received = tokio::time::timeout(Duration::from_millis(100), rx.recv()).await;
        assert!(
            received.is_err(),
            "no HTTP request should be sent while queue is saturated"
        );

        drop(held);
        server.abort();
    }

    #[tokio::test]
    async fn shutdown_drain_waits_for_in_flight_webhook_delivery() {
        shutdown::install();

        let (started_tx, started_rx) = oneshot::channel::<()>();
        let (release_tx, release_rx) = oneshot::channel::<()>();
        let started_tx = Arc::new(tokio::sync::Mutex::new(Some(started_tx)));
        let release_rx = Arc::new(tokio::sync::Mutex::new(Some(release_rx)));

        let app = axum::Router::new().route(
            "/hook",
            axum::routing::post(move || {
                let started_tx = Arc::clone(&started_tx);
                let release_rx = Arc::clone(&release_rx);
                async move {
                    if let Some(tx) = started_tx.lock().await.take() {
                        let _ = tx.send(());
                    }
                    if let Some(rx) = release_rx.lock().await.take() {
                        let _ = rx.await;
                    }
                    axum::http::StatusCode::NO_CONTENT
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let cfg = WebhookConfig::from_env_values(
            Some(&format!("http://{addr}/hook")),
            None,
            Some("5"),
            None,
        )
        .unwrap()
        .unwrap();
        let webhook = ApprovalWebhook::build(cfg).await.unwrap();

        webhook.send_resolved("apr_drain", "ws_drain", ResolvedOutcome::ShuttingDown);

        // Poll drain_connections immediately after send_resolved returns to
        // prove the TaskGuard was acquired synchronously before spawning.
        let mut drain = std::pin::pin!(shutdown::drain_connections(Duration::from_secs(5)));
        tokio::select! {
            biased;
            res = &mut drain => panic!("drain finished before delivery even started: {res}"),
            res = tokio::time::timeout(Duration::from_secs(3), started_rx) => {
                res.unwrap().unwrap();
            }
        }

        let finished_early = tokio::select! {
            biased;
            res = &mut drain => Some(res),
            () = tokio::time::sleep(Duration::from_millis(50)) => None,
        };
        assert_eq!(
            finished_early, None,
            "drain_connections must wait while webhook delivery is in-flight"
        );

        let _ = release_tx.send(());
        assert!(
            drain.await,
            "drain_connections should complete once delivery finishes"
        );
        server.abort();
    }

    #[tokio::test]
    async fn hold_and_guard_drop_deliver_pending_and_resolved_webhooks() {
        let (addr, mut rx, server) = spawn_capture_server().await;
        let workspace_id = "ws_hold_lifecycle";
        let cfg = WebhookConfig::from_env_values(
            Some(&format!("http://{addr}/hook")),
            None,
            Some("5"),
            None,
        )
        .unwrap()
        .unwrap();
        let _registered =
            ScopedTestWebhook::register(workspace_id, ApprovalWebhook::build(cfg).await.unwrap());
        let store = crate::in_memory();

        let make_approval = |id: &str| {
            let mut a = sample_approval();
            a.id = id.to_string();
            a.workspace_id = workspace_id.to_string();
            let now = unix_now();
            a.created_at = now;
            a.expires_at = now + 600;
            a
        };

        async fn recv_json(rx: &mut mpsc::Receiver<Captured>) -> (String, Value) {
            let cap = tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            let body: Value = serde_json::from_slice(&cap.body).unwrap();
            (cap.event, body)
        }

        // 1. Approved (single request and whole-command approval)
        for (id, decision, expected_command) in [
            ("apr_hold_approved", ApprovalDecision::Approve, false),
            (
                "apr_hold_approved_cmd",
                ApprovalDecision::ApproveCommand,
                true,
            ),
        ] {
            let approval = make_approval(id);
            let s = Arc::clone(&store);
            let approval_id = approval.id.clone();
            tokio::spawn(async move {
                while s
                    .get_pending("org_1", workspace_id, &approval_id)
                    .await
                    .is_none()
                {
                    tokio::task::yield_now().await;
                }
                assert!(
                    s.submit_outcome(
                        "org_1",
                        workspace_id,
                        &approval_id,
                        DecisionOutcome {
                            decision,
                            approved_by: Some("reviewer".into()),
                        },
                    )
                    .await
                );
            });
            let outcome = hold(&store, &approval, None, std::future::pending(), || {}).await;
            assert_eq!(
                outcome,
                HoldOutcome::Approved {
                    approved_by: Some("reviewer".into()),
                    command: expected_command,
                }
            );

            let (ev1, body1) = recv_json(&mut rx).await;
            let (ev2, body2) = recv_json(&mut rx).await;
            let events = [(ev1, body1), (ev2, body2)];
            assert!(events
                .iter()
                .any(|(e, b)| e == "approval.pending" && b["id"] == id));
            assert!(events.iter().any(|(e, b)| e == "approval.resolved"
                && b["id"] == id
                && b["outcome"] == "approved"));
        }

        // 2. Denied
        {
            let approval = make_approval("apr_hold_denied");
            let s = Arc::clone(&store);
            let id = approval.id.clone();
            tokio::spawn(async move {
                while s.get_pending("org_1", workspace_id, &id).await.is_none() {
                    tokio::task::yield_now().await;
                }
                assert!(
                    s.submit_outcome(
                        "org_1",
                        workspace_id,
                        &id,
                        DecisionOutcome {
                            decision: ApprovalDecision::Deny,
                            approved_by: Some("reviewer".into()),
                        },
                    )
                    .await
                );
            });
            let outcome = hold(&store, &approval, None, std::future::pending(), || {}).await;
            assert_eq!(
                outcome,
                HoldOutcome::Rejected {
                    rejection: Rejection::Declined,
                    decided_by: Some("reviewer".into()),
                }
            );

            let (ev1, body1) = recv_json(&mut rx).await;
            let (ev2, body2) = recv_json(&mut rx).await;
            let events = [(ev1, body1), (ev2, body2)];
            assert!(events
                .iter()
                .any(|(e, b)| e == "approval.pending" && b["id"] == "apr_hold_denied"));
            assert!(events.iter().any(|(e, b)| e == "approval.resolved"
                && b["id"] == "apr_hold_denied"
                && b["outcome"] == "denied"));
        }

        // 3. Expired (removing the pending approval closes its decision channel without an outcome)
        {
            let approval = make_approval("apr_hold_expired");
            let s = Arc::clone(&store);
            let id = approval.id.clone();
            tokio::spawn(async move {
                while s.get_pending("org_1", workspace_id, &id).await.is_none() {
                    tokio::task::yield_now().await;
                }
                s.remove("org_1", workspace_id, &id).await;
            });
            let outcome = hold(&store, &approval, None, std::future::pending(), || {}).await;
            assert_eq!(
                outcome,
                HoldOutcome::Rejected {
                    rejection: Rejection::Expired,
                    decided_by: None,
                }
            );

            let (ev1, body1) = recv_json(&mut rx).await;
            let (ev2, body2) = recv_json(&mut rx).await;
            let events = [(ev1, body1), (ev2, body2)];
            assert!(events
                .iter()
                .any(|(e, b)| e == "approval.pending" && b["id"] == "apr_hold_expired"));
            assert!(events.iter().any(|(e, b)| e == "approval.resolved"
                && b["id"] == "apr_hold_expired"
                && b["outcome"] == "expired"));
        }

        // 4. Withdrawn
        {
            let approval = make_approval("apr_hold_withdrawn");
            let outcome = hold(&store, &approval, None, std::future::ready(()), || {}).await;
            assert_eq!(outcome, HoldOutcome::Withdrawn);

            let (ev1, body1) = recv_json(&mut rx).await;
            let (ev2, body2) = recv_json(&mut rx).await;
            let events = [(ev1, body1), (ev2, body2)];
            assert!(events
                .iter()
                .any(|(e, b)| e == "approval.pending" && b["id"] == "apr_hold_withdrawn"));
            assert!(events.iter().any(|(e, b)| e == "approval.resolved"
                && b["id"] == "apr_hold_withdrawn"
                && b["outcome"] == "withdrawn"));
        }

        // 5. Cancelled via ApprovalGuard::drop when the hold future is dropped
        {
            let approval = make_approval("apr_hold_cancelled");
            let (stored_tx, stored_rx) = oneshot::channel();
            let mut hold_fut = Box::pin(hold(
                &store,
                &approval,
                None,
                std::future::pending(),
                move || {
                    let _ = stored_tx.send(());
                },
            ));
            tokio::select! {
                _ = &mut hold_fut => panic!("hold should stay pending until dropped"),
                res = stored_rx => res.unwrap(),
            }
            drop(hold_fut);

            let (ev1, body1) = recv_json(&mut rx).await;
            let (ev2, body2) = recv_json(&mut rx).await;
            let events = [(ev1, body1), (ev2, body2)];
            assert!(events
                .iter()
                .any(|(e, b)| e == "approval.pending" && b["id"] == "apr_hold_cancelled"));
            assert!(events.iter().any(|(e, b)| e == "approval.resolved"
                && b["id"] == "apr_hold_cancelled"
                && b["outcome"] == "cancelled"));
            assert!(store
                .get_pending("org_1", workspace_id, "apr_hold_cancelled")
                .await
                .is_none());
        }

        server.abort();
    }
}

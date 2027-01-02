//! Manual approval store for the gateway.
//!
//! When a request matches a `manual_approval` policy rule, the gateway holds
//! the request and stores a [`PendingApproval`] here. The SDK long-polls for
//! pending approvals and submits decisions via the gateway API.
//!
//! Two backends behind one trait, selected at startup by the composition
//! root's `wiring`:
//! the build's shared store when one is configured (multi-instance
//! deployments), else an in-memory `DashMap` with `tokio::sync` channels.
//!
//! **Redis decision delivery uses `BLPOP`** (not pub/sub) to avoid the
//! subscribe-before-publish race condition that would lose decisions
//! submitted between `store()` and `SUBSCRIBE`. New-approval notifications
//! use pub/sub, so a poll subscribes ([`ApprovalStore::subscribe_new`])
//! BEFORE its decisive list: an approval stored in between is then either in
//! the list or delivered to the subscription, never lost (a missed
//! notification would hold the poll for its whole 30s window).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, watch};
use tracing::{debug, warn};

pub mod command;
pub mod hold;
pub mod kept;

pub use command::CommandPasses;
pub use kept::KeptCalls;

// ── Constants ──────────────────────────────────────────────────────────

/// How long a pending approval lives before it expires (seconds).
pub const APPROVAL_TIMEOUT_SECS: u64 = 180;

/// How often the background task cleans up expired approvals (seconds).
const CLEANUP_INTERVAL_SECS: u64 = 30;

/// Buffer size for broadcast channels used for long-poll notifications.
const BROADCAST_CAPACITY: usize = 16;

// ── Data types ─────────────────────────────────────────────────────────

/// A request awaiting manual approval.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PendingApproval {
    pub id: String,
    pub organization_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub session_name: String,
    pub method: String,
    pub scheme: String,
    pub host: String,
    pub path: String,
    pub headers: HashMap<String, String>,
    pub body_preview: Option<String>,
    /// Structured, human-readable summary of the request for approval cards.
    /// `None` for older records; consumers fall back to `body_preview`.
    #[serde(default)]
    pub summary: Option<summary::ApprovalSummary>,
    /// The request body as the agent sent it, for the approver's "Raw
    /// request" view. See [`RawBody::from_bytes`] for the bounds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_body: Option<RawBody>,
    /// The catalog app this request is for (e.g. `salesforce`), so cards can
    /// show its logo. `None` when the host matches no known app.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    /// The agent's own claim that this request is one of several serving a
    /// single task ("add 39 contacts"), so cards can group them. Grouping
    /// only: it grants nothing, every request is still held and decided on
    /// its own. From the `X-OneCLI-Batch*` headers, which are never forwarded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch: Option<ApprovalBatch>,
    /// The generation-stable `logical_id` of the WORKSPACE rule that held
    /// this request (stable across policy republishes, unlike the snapshot
    /// row id), which "Always allow" re-checks against the permission. `None`
    /// when no workspace rule held it: an organization rule (never named to
    /// every member), or none (a secret read held by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<String>,
    /// The connection permission's catalog tool this request hit, when a permission row
    /// listing that tool as "needs approval" is what held it: what an "Always
    /// allow" click flips to allowed. `None` for every other holder (a
    /// permission's "all other writes" catch-all, a custom rule, the Default Rule,
    /// a secret), and then no card offers Always allow.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub always_allow_tool: Option<common::always_allow_tool::AlwaysAllowTool>,
    /// Set for a kept call: the gateway holds the whole call and sends it
    /// itself when a person approves ([`kept`]). `None` for a held call,
    /// which waits on its agent's open connection ([`hold`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kept: Option<kept::Kept>,
    /// The command this call belongs to, when `onecli exec` said one and
    /// the call goes out with a credential: a person can then approve the
    /// whole command ([`command`]). `None` for every other call, and then
    /// no card offers it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<command::Command>,
    pub created_at: u64,
    pub expires_at: u64,
}

/// Largest raw body an approval carries (it lives in Redis and on every poll).
const RAW_BODY_MAX: usize = 8 * 1024;

/// Request headers an agent sets to group the requests of one task.
const BATCH_ID_HEADER: &str = "x-onecli-batch";
const BATCH_LABEL_HEADER: &str = "x-onecli-batch-label";
const BATCH_TOTAL_HEADER: &str = "x-onecli-batch-total";

/// The three batch headers, for the forwarders' strip lists (HTTP and
/// WebSocket): they are for OneCLI only and never reach the upstream API.
pub const BATCH_HEADERS: [&str; 3] = [BATCH_ID_HEADER, BATCH_LABEL_HEADER, BATCH_TOTAL_HEADER];

const BATCH_ID_MAX: usize = 64;
const BATCH_LABEL_MAX: usize = 120;
const BATCH_TOTAL_MAX: u32 = 500;

/// A task grouping claimed by the agent. Every field is agent-supplied and
/// shown as the agent's claim; nothing here changes what is allowed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApprovalBatch {
    /// Opaque id shared by the task's requests: 1-64 of `[A-Za-z0-9_-]`.
    pub id: String,
    /// What the agent says the task is, single line, at most 120 chars.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// How many requests the agent says the task will send, 1-500.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u32>,
}

impl ApprovalBatch {
    /// Parse the batch headers. `None` unless the id is well-formed; a bad
    /// label or total is dropped on its own, never fails the id.
    pub fn from_headers(get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let id = get(BATCH_ID_HEADER)?.trim().to_string();
        let well_formed = !id.is_empty()
            && id.len() <= BATCH_ID_MAX
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        if !well_formed {
            return None;
        }
        let label = get(BATCH_LABEL_HEADER)
            .map(|l| {
                let words = common::exec_run::one_line(&l);
                let mut capped: String = words.chars().take(BATCH_LABEL_MAX).collect();
                capped.truncate(capped.trim_end().len());
                capped
            })
            .filter(|l| !l.is_empty());
        let total = get(BATCH_TOTAL_HEADER)
            .and_then(|t| t.trim().parse::<u32>().ok())
            .filter(|t| (1..=BATCH_TOTAL_MAX).contains(t));
        Some(Self { id, label, total })
    }
}

/// The held request's body, for the approver's "Raw request" view, so the
/// readable summary can be checked against what will be sent. Captured BEFORE
/// credential injection (injection only touches headers, the query and the
/// path), so it never holds a secret the gateway added. What the agent itself
/// put in the body is masked as on the readable card: secret-named fields and
/// the credentials of a URL ([`summary::mask_secrets`]). Text only: a binary
/// body is flagged, not shipped.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawBody {
    /// UTF-8 text, at most 8 KiB, cut on a char boundary, with secrets
    /// masked. Empty when `binary`.
    pub text: String,
    /// The body is longer than `text`.
    pub truncated: bool,
    /// The body is not UTF-8 text, so none of it is shown.
    pub binary: bool,
    /// At least one secret was masked as `***`.
    #[serde(default)]
    pub redacted: bool,
}

impl RawBody {
    /// `bytes` is the gateway's bounded peek of the body (larger than the
    /// 8 KiB kept), so a longer `bytes` means truncated.
    /// `None` for an empty body.
    #[must_use]
    pub fn from_bytes(bytes: &[u8]) -> Option<Self> {
        if bytes.is_empty() {
            return None;
        }
        let truncated = bytes.len() > RAW_BODY_MAX;
        let head = &bytes[..bytes.len().min(RAW_BODY_MAX)];
        let text = match std::str::from_utf8(head) {
            Ok(s) => s,
            // A multi-byte char split by the cut is fine; anything else is binary.
            Err(e) if truncated && e.error_len().is_none() => {
                std::str::from_utf8(&head[..e.valid_up_to()]).unwrap_or_default()
            }
            Err(_) => {
                return Some(Self {
                    text: String::new(),
                    truncated,
                    binary: true,
                    redacted: false,
                })
            }
        };
        let (text, redacted) = summary::mask_secrets(text);
        Some(Self {
            text,
            truncated,
            binary: false,
            redacted,
        })
    }
}

/// The decision made by the SDK consumer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    Approve,
    Deny,
    /// Approve the whole command the call belongs to ([`command`]): one run
    /// of it goes without asking. A call that waits on its connection goes
    /// out as part of its run. Of any other, nothing is sent.
    ApproveCommand,
}

/// A submitted decision plus the identity that made it.
///
/// `approved_by` carries the deciding user (from the gateway `AuthUser`), or
/// `None` for a legacy decision without attribution. It is delivered to the
/// held request so it can be stamped onto the request log (for Redis it is
/// serialized as the decision payload).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecisionOutcome {
    pub decision: ApprovalDecision,
    #[serde(default)]
    pub approved_by: Option<String>,
}

// ── DecisionReceiver ───────────────────────────────────────────────────

/// A decision could not be observed. This is not a reviewer denial or expiry.
/// Variants contain no backend payloads or credentials and are safe to log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecisionWaitError {
    Connection,
    InvalidDecision,
    Receive,
}

impl std::fmt::Display for DecisionWaitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Connection => "approval store connection failed",
            Self::InvalidDecision => "approval store returned an invalid decision",
            Self::Receive => "approval store decision receive failed",
        })
    }
}

impl std::error::Error for DecisionWaitError {}

/// One waiter behind [`ApprovalStore::prepare_wait`].
///
/// Must be created **before** calling `store()` to avoid a race where the
/// SDK submits a decision before the gateway starts listening. A trait object
/// rather than an enum so this shared module does not have to name every
/// backend: each store constructs its own waiter.
#[async_trait]
pub trait DecisionWait: Send {
    /// `Ok(None)` means expiry, never a transport or decoding failure.
    async fn wait(
        self: Box<Self>,
        timeout: Duration,
    ) -> Result<Option<DecisionOutcome>, DecisionWaitError>;
}

/// Opaque receiver returned by [`ApprovalStore::prepare_wait`].
pub type DecisionReceiver = Box<dyn DecisionWait>;

/// A subscription to new-approval notifications, opened by
/// [`ApprovalStore::subscribe_new`] / [`ApprovalStore::subscribe_new_for_org`].
///
/// Open it **before** listing pending approvals, then wait on it only if the
/// list is empty. An approval stored after the subscription opened wakes the
/// wait even if it landed before `wait` was called; one stored before it is
/// in the list. Subscribing only after an empty list leaves a gap where a
/// store notifies nobody and the poll sleeps its whole window.
#[async_trait]
pub trait NewApprovalWait: Send {
    /// `true` once an approval was stored after the subscription opened,
    /// `false` on timeout (or when the subscription could not be opened).
    async fn wait(self: Box<Self>, timeout: Duration) -> bool;
}

/// Opaque subscription returned by [`ApprovalStore::subscribe_new`].
pub type NewApprovalReceiver = Box<dyn NewApprovalWait>;

/// In-memory waiter: a watch channel completed by `submit_decision`.
struct InMemoryDecisionWait {
    rx: watch::Receiver<Option<DecisionOutcome>>,
}

#[async_trait]
impl DecisionWait for InMemoryDecisionWait {
    async fn wait(
        self: Box<Self>,
        timeout: Duration,
    ) -> Result<Option<DecisionOutcome>, DecisionWaitError> {
        Ok(wait_in_memory(self.rx, timeout).await)
    }
}

/// Watch-channel wait: resolves as soon as `submit_decision` stores an outcome.
async fn wait_in_memory(
    mut rx: watch::Receiver<Option<DecisionOutcome>>,
    timeout: Duration,
) -> Option<DecisionOutcome> {
    // Check if decision was already made (e.g., very fast SDK response).
    if let Some(outcome) = rx.borrow().clone() {
        return Some(outcome);
    }

    // Wait for the value to change, with timeout.
    tokio::time::timeout(timeout, async {
        loop {
            // `changed()` returns Err if the sender is dropped (cleanup).
            if rx.changed().await.is_err() {
                return None;
            }
            if let Some(outcome) = rx.borrow().clone() {
                return Some(outcome);
            }
        }
    })
    .await
    .unwrap_or_default()
}

// ── ApprovalGuard ──────────────────────────────────────────────────────

/// What a guard runs when it is dropped while armed: its lane's close of the
/// request's log row ([`ApprovalGuard::on_dropped`]).
pub type OnDropped = Box<dyn FnOnce() + Send>;

/// RAII guard that cleans up a pending approval if the request is cancelled.
///
/// When an agent disconnects while waiting for approval, tokio drops the
/// `forward_request` future. The guard's `Drop` impl spawns a cleanup task
/// to remove the orphaned approval from the store immediately, instead of
/// waiting for the 5-minute expiry.
///
/// Call [`defuse`](Self::defuse) when the decision is handled normally
/// (approve, deny, or timeout) to prevent double-cleanup.
pub struct ApprovalGuard {
    approval_id: Option<String>,
    org_id: String,
    workspace_id: String,
    store: Arc<dyn ApprovalStore>,
    on_dropped: Option<OnDropped>,
}

impl ApprovalGuard {
    pub fn new(
        id: String,
        org_id: String,
        workspace_id: String,
        store: Arc<dyn ApprovalStore>,
    ) -> Self {
        Self {
            approval_id: Some(id),
            org_id,
            workspace_id,
            store,
            on_dropped: None,
        }
    }

    /// What to run when the guard is dropped while armed, once the approval
    /// is out of the store: the request's log row is closed as cancelled.
    ///
    /// The lane queues that close where it queued the row itself, so a
    /// request dropped right after it was held still finds its row.
    pub fn on_dropped(&mut self, run: OnDropped) {
        self.on_dropped = Some(run);
    }

    /// Prevent cleanup on drop. Call when the decision is handled normally.
    pub fn defuse(&mut self) {
        self.approval_id = None;
        self.on_dropped = None;
    }
}

impl Drop for ApprovalGuard {
    fn drop(&mut self) {
        if let Some(id) = self.approval_id.take() {
            let store = Arc::clone(&self.store);
            let org_id = self.org_id.clone();
            let workspace_id = self.workspace_id.clone();
            let on_dropped = self.on_dropped.take();
            tokio::spawn(async move {
                store.remove(&org_id, &workspace_id, &id).await;
                if let Some(run) = on_dropped {
                    run();
                }
                debug!(approval_id = %id, "cleaned up cancelled approval");
            });
        }
    }
}

// ── Trait ───────────────────────────────────────────────────────────────

#[async_trait]
pub trait ApprovalStore: KeptCalls + CommandPasses {
    /// Prepare a decision receiver for the given approval ID.
    ///
    /// **Must be called before `store()`** to prevent a race condition where
    /// the SDK submits a decision before the gateway starts listening.
    async fn prepare_wait(&self, org_id: &str, workspace_id: &str, id: &str) -> DecisionReceiver;

    /// Store a pending approval and notify long-polling waiters.
    ///
    /// Returns `Err` if the store is unavailable. The caller should fail the
    /// request immediately (502) rather than letting it hang for 5 minutes.
    async fn store(&self, approval: &PendingApproval) -> anyhow::Result<()>;

    /// Get a single pending approval by ID. O(1) lookup.
    async fn get_pending(
        &self,
        org_id: &str,
        workspace_id: &str,
        id: &str,
    ) -> Option<PendingApproval>;

    /// List all non-expired pending approvals for a workspace. A store
    /// that could not be asked lists none.
    async fn list_pending(&self, org_id: &str, workspace_id: &str) -> Vec<PendingApproval> {
        self.try_list_pending(org_id, workspace_id)
            .await
            .unwrap_or_else(|error| {
                warn!(error = ?error, "the pending approvals could not be listed");
                Vec::new()
            })
    }

    /// [`list_pending`](Self::list_pending) for a caller that must tell a
    /// store that could not be asked (`Err`) from one that holds none: an
    /// agent is then told to ask again, never that nothing of its own
    /// waits.
    async fn try_list_pending(
        &self,
        org_id: &str,
        workspace_id: &str,
    ) -> anyhow::Result<Vec<PendingApproval>>;

    /// List all non-expired pending approvals across every workspace in an org.
    /// Backs the org poll (`GET /v1/org/approvals/pending`, the private crate's `org_routes`).
    async fn list_pending_for_org(&self, org_id: &str) -> Vec<PendingApproval>;

    /// Remove a pending approval (after decision or expiry).
    async fn remove(&self, org_id: &str, workspace_id: &str, id: &str);

    /// Subscribe to approvals stored for this workspace from now on.
    ///
    /// **Must be called before the list it guards** (see [`NewApprovalWait`]).
    async fn subscribe_new(&self, org_id: &str, workspace_id: &str) -> NewApprovalReceiver;

    /// Subscribe to approvals stored in any of the org's workspaces from now
    /// on. Org-scoped counterpart of [`ApprovalStore::subscribe_new`]; backs
    /// the org long-poll (mounted through the extra routes hook).
    async fn subscribe_new_for_org(&self, org_id: &str) -> NewApprovalReceiver;

    /// Deliver a decision (with its attribution) to a
    /// pending approval. Wakes the held request.
    /// Returns `true` if the approval was found and decision delivered.
    async fn submit_outcome(
        &self,
        org_id: &str,
        workspace_id: &str,
        id: &str,
        outcome: DecisionOutcome,
    ) -> bool;
}

// ── In-memory implementation ───────────────────────────────────────────

struct InMemoryApprovalStore {
    /// Pending approvals: approval_id → PendingApproval.
    pending: DashMap<String, PendingApproval>,

    /// Long-polling wake-up: workspace_id → broadcast::Sender<()>.
    new_notify: DashMap<String, broadcast::Sender<()>>,

    /// Decision delivery: approval_id → watch::Sender<Option<DecisionOutcome>>.
    decisions: DashMap<String, watch::Sender<Option<DecisionOutcome>>>,

    /// Kept calls: everything about them but their cards ([`kept`]).
    kept: std::sync::Mutex<kept::InMemoryKept>,

    /// Approved commands ([`command`]).
    passes: DashMap<command::PassKey, command::HeldPass>,
}

impl InMemoryApprovalStore {
    fn new() -> Self {
        Self {
            pending: DashMap::new(),
            new_notify: DashMap::new(),
            decisions: DashMap::new(),
            kept: std::sync::Mutex::default(),
            passes: DashMap::new(),
        }
    }

    /// Wake whoever long-polls for this approval's workspace or organization.
    fn notify_new(&self, approval: &PendingApproval) {
        let notify_key = format!("{}:{}", approval.organization_id, approval.workspace_id);
        if let Some(sender) = self.new_notify.get(&notify_key) {
            let _ = sender.send(()); // ok if no receivers
        }

        // Wake a cross-workspace org poll too (keyed by org only — distinct from
        // the "{org}:{workspace}" per-workspace key, so the two never collide).
        if let Some(sender) = self.new_notify.get(&approval.organization_id) {
            let _ = sender.send(());
        }
    }

    /// Subscribe to a notify key. The receiver buffers a send that lands
    /// before `wait` is called, which is what closes the list/wait gap.
    fn subscribe_key(&self, notify_key: String) -> NewApprovalReceiver {
        // Subscribe under the DashMap guard and drop it at once: the guard is
        // never held across an await.
        let rx = self
            .new_notify
            .entry(notify_key)
            .or_insert_with(|| broadcast::channel(BROADCAST_CAPACITY).0)
            .subscribe();
        Box::new(InMemoryNewApprovalWait { rx })
    }
}

/// In-memory new-approval subscription: a broadcast receiver.
struct InMemoryNewApprovalWait {
    rx: broadcast::Receiver<()>,
}

#[async_trait]
impl NewApprovalWait for InMemoryNewApprovalWait {
    async fn wait(mut self: Box<Self>, timeout: Duration) -> bool {
        tokio::time::timeout(timeout, self.rx.recv()).await.is_ok()
    }
}

#[async_trait]
impl ApprovalStore for InMemoryApprovalStore {
    async fn prepare_wait(&self, _org_id: &str, _workspace_id: &str, id: &str) -> DecisionReceiver {
        let (tx, rx) = watch::channel(None);
        self.decisions.insert(id.to_string(), tx);
        Box::new(InMemoryDecisionWait { rx })
    }

    async fn store(&self, approval: &PendingApproval) -> anyhow::Result<()> {
        self.pending.insert(approval.id.clone(), approval.clone());
        self.notify_new(approval);
        Ok(())
    }

    async fn get_pending(
        &self,
        _org_id: &str,
        _workspace_id: &str,
        id: &str,
    ) -> Option<PendingApproval> {
        let entry = self.pending.get(id)?;
        if entry.expires_at > unix_now() {
            Some(entry.value().clone())
        } else {
            // A kept call out of time stays until it is settled ([`kept`]).
            let held = entry.kept.is_none();
            drop(entry); // release guard before mutation
            if held {
                self.pending.remove(id);
            }
            None
        }
    }

    async fn try_list_pending(
        &self,
        _org_id: &str,
        workspace_id: &str,
    ) -> anyhow::Result<Vec<PendingApproval>> {
        let now = unix_now();
        Ok(self
            .pending
            .iter()
            .filter(|e| e.workspace_id == workspace_id && e.expires_at > now)
            .map(|e| e.value().clone())
            .collect())
    }

    async fn list_pending_for_org(&self, org_id: &str) -> Vec<PendingApproval> {
        let now = unix_now();
        self.pending
            .iter()
            .filter(|e| e.organization_id == org_id && e.expires_at > now)
            .map(|e| e.value().clone())
            .collect()
    }

    async fn remove(&self, _org_id: &str, _workspace_id: &str, id: &str) {
        self.pending.remove(id);
        self.decisions.remove(id);
    }

    async fn subscribe_new(&self, org_id: &str, workspace_id: &str) -> NewApprovalReceiver {
        self.subscribe_key(format!("{org_id}:{workspace_id}"))
    }

    async fn subscribe_new_for_org(&self, org_id: &str) -> NewApprovalReceiver {
        // Org-scoped notify keyed by the bare org id (see `store`).
        self.subscribe_key(org_id.to_string())
    }

    async fn submit_outcome(
        &self,
        _org_id: &str,
        _workspace_id: &str,
        id: &str,
        outcome: DecisionOutcome,
    ) -> bool {
        if let Some((_, tx)) = self.decisions.remove(id) {
            let _ = tx.send(Some(outcome));
            self.pending.remove(id);
            true
        } else {
            false
        }
    }
}

/// Current unix timestamp in seconds.
pub fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Remove expired approvals and close their waiters without inventing a review.
/// A kept call out of time is left for whoever settles it ([`kept`]), and
/// settled calls go once their own time is up.
fn cleanup_expired(store: &InMemoryApprovalStore, now: u64) {
    let expired: Vec<String> = store
        .pending
        .iter()
        .filter(|e| e.kept.is_none() && e.expires_at <= now)
        .map(|e| e.id.clone())
        .collect();

    for id in &expired {
        store.decisions.remove(id);
        store.pending.remove(id);
    }

    if !expired.is_empty() {
        debug!(count = expired.len(), "cleaned up expired approvals");
    }

    store
        .kept
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .drop_expired(now);
}

/// Drop the notification channels nobody is subscribed to, so the map does
/// not grow with every workspace and organization that was ever polled.
///
/// A channel with a subscriber stays, whatever is pending: dropping its
/// sender closes the receiver, which a waiting poll reads as a new approval,
/// so the poll would answer early with nothing.
fn prune_idle_notifiers(store: &InMemoryApprovalStore) {
    store
        .new_notify
        .retain(|_, sender| sender.receiver_count() > 0);
}

/// Background task that cleans up expired approvals every 30 seconds.
/// Dropping decision senders unblocks held requests as expired, not declined.
/// In-memory only — the Redis backend expires keys via their TTLs.
fn start_cleanup_task(store: Arc<InMemoryApprovalStore>) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(CLEANUP_INTERVAL_SECS));
        loop {
            interval.tick().await;
            let now = unix_now();
            cleanup_expired(&store, now);
            store.passes.retain(|_, pass| !pass.expired(now));

            prune_idle_notifiers(&store);
        }
    });
}

/// The in-memory approval store with its cleanup task (single-instance
/// deployments, unit tests).
///
/// Backend selection lives in the composition root (`wiring`): the build's
/// shared stores hook when it has one, else this store.
pub fn in_memory() -> Arc<dyn ApprovalStore> {
    let store = Arc::new(InMemoryApprovalStore::new());
    start_cleanup_task(Arc::clone(&store));
    store
}

// ── Poll wire shapes ────────────────────────────────────────────────────

/// Query parameters for the pending approvals endpoint.
/// `pub(crate)` so the org route in `org_routes` can reuse the same shape.
#[derive(serde::Deserialize)]
pub struct PendingParams {
    /// Comma-separated approval IDs to exclude (already being processed by the SDK).
    /// Allows the server to enter long-poll when all pending approvals are in-flight.
    #[serde(default)]
    pub exclude: String,
    /// `wait=0` answers the current pending set at once instead of
    /// long-polling while it is empty: a one-shot read for a server-side
    /// check that must not sit in a 30s hold. Absent = long-poll (default).
    #[serde(default)]
    pub wait: Option<u8>,
}

impl PendingParams {
    /// Whether an empty pending set should be long-polled.
    pub fn long_poll(&self) -> bool {
        self.wait != Some(0)
    }
}

/// How long a woken approval long-poll waits before answering, so a burst of
/// parallel requests (which land a few hundred ms apart) reaches every
/// surface as one set. Shared by the workspace and org polls; every poll
/// client's timeout leaves room for the 30s hold plus this.
pub const BURST_COALESCE: std::time::Duration = std::time::Duration::from_millis(750);

/// Format a unix timestamp (seconds) as an ISO 8601 UTC string.
/// Falls back to epoch if the timestamp is invalid.
/// `pub(crate)` so the org route in `org_routes` can render timestamps identically.
pub fn format_unix_ts(secs: u64) -> String {
    use std::time::{Duration, UNIX_EPOCH};
    let dt = UNIX_EPOCH + Duration::from_secs(secs);
    // time crate is already a dependency (for certificate validity)
    let odt = time::OffsetDateTime::from(dt);
    odt.format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
}

/// Render a pending approval as its poll-row wire shape. Shared with the org
/// poll (`org_routes`), which must stay byte-identical to this one.
pub fn pending_approval_row(a: &PendingApproval) -> serde_json::Value {
    let mut row = serde_json::json!({
        "id": a.id,
        "workspaceId": a.workspace_id,
        "method": a.method,
        "url": format!("{}://{}{}", a.scheme, a.host, a.path),
        "host": a.host,
        "path": a.path,
        "headers": a.headers,
        "bodyPreview": a.body_preview,
        "summary": a.summary,
        "rawBody": a.raw_body,
        "app": a.app,
        "batch": a.batch,
        // Logical (generation-stable) id of the holding rule, or null.
        "ruleId": a.rule_id,
        // The tool an Always allow click flips, or null (see the field).
        "alwaysAllowTool": a.always_allow_tool,
        "session": { "id": a.session_id, "name": a.session_name },
        // A kept call is sent by the gateway on approval; a held one waits
        // on its agent's connection.
        "kept": a.kept.is_some(),
        "state": a.kept.as_ref().map_or("waiting", |kept| kept.state.as_str()),
        // The command's line as its agent gave it, or null: a card with one
        // can be answered for the whole command.
        "command": a.command.as_ref().map(|command| &command.text),
        // Whether approving that command covers its reads only: this call
        // only reads, as the gateway judged it.
        "commandReadsOnly": a.command.as_ref().is_some_and(|command| command.reads),
        // Its command is the one thing to approve: its call is not stored.
        "commandOnly": a.kept.as_ref().is_some_and(|kept| kept.command_only),
        "sendFailure": a.kept.as_ref().filter(|kept| kept.unreachable).map(|_| "unreachable"),
        "createdAt": format_unix_ts(a.created_at),
        "expiresAt": format_unix_ts(a.expires_at),
    });
    // Rename compat (temporary): dual-emit the legacy `projectId` field old
    // SDKs read and echo back as the decision's scope header.
    common::compat::dual_emit_legacy_workspace(&mut row, &a.workspace_id);
    row
}

// ── Tests ──────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    fn headers<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(k, _)| *k == name)
                .map(|(_, v)| (*v).to_string())
        }
    }

    #[test]
    fn batch_parses_a_well_formed_task() {
        let b = ApprovalBatch::from_headers(headers(&[
            (BATCH_ID_HEADER, "b7f3-task_1"),
            (
                BATCH_LABEL_HEADER,
                "  Add 39 contacts\n from\u{202E} the list  ",
            ),
            (BATCH_TOTAL_HEADER, "39"),
        ]))
        .unwrap();
        assert_eq!(b.id, "b7f3-task_1");
        // Control and bidi characters and runs of whitespace collapse to
        // single spaces.
        assert_eq!(b.label.as_deref(), Some("Add 39 contacts from the list"));
        assert_eq!(b.total, Some(39));
    }

    #[test]
    fn batch_rejects_a_malformed_id_and_drops_bad_fields_alone() {
        for bad in ["", "has space", "a/b", "<script>", &"x".repeat(65)] {
            assert!(
                ApprovalBatch::from_headers(headers(&[(BATCH_ID_HEADER, bad)])).is_none(),
                "{bad:?}"
            );
        }
        let b = ApprovalBatch::from_headers(headers(&[
            (BATCH_ID_HEADER, "ok"),
            (BATCH_LABEL_HEADER, &"é".repeat(300)),
            (BATCH_TOTAL_HEADER, "9999"),
        ]))
        .unwrap();
        assert_eq!(b.label.as_ref().map(|l| l.chars().count()), Some(120));
        assert_eq!(b.total, None, "out-of-range total is dropped, not clamped");
        assert!(ApprovalBatch::from_headers(headers(&[])).is_none());
        // A cut never leaves a trailing space; a blank label is no label.
        let cut = format!("{} tail", "w".repeat(BATCH_LABEL_MAX));
        let b = ApprovalBatch::from_headers(headers(&[
            (BATCH_ID_HEADER, "ok"),
            (BATCH_LABEL_HEADER, &cut),
        ]))
        .unwrap();
        assert_eq!(b.label.as_deref(), Some(&*"w".repeat(BATCH_LABEL_MAX)));
        let blank = ApprovalBatch::from_headers(headers(&[
            (BATCH_ID_HEADER, "ok"),
            (BATCH_LABEL_HEADER, " \u{202E}\t"),
        ]))
        .unwrap();
        assert_eq!(blank.label, None);
    }

    #[test]
    fn batch_is_on_the_poll_row_only_when_present() {
        let mut a = make_approval("ap-1", "ws-1");
        assert!(pending_approval_row(&a)["batch"].is_null());
        a.batch = ApprovalBatch::from_headers(headers(&[(BATCH_ID_HEADER, "t1")]));
        assert_eq!(pending_approval_row(&a)["batch"]["id"], "t1");
    }

    #[test]
    fn rule_id_is_on_the_poll_row_and_survives_storage() {
        let mut a = make_approval("ap-1", "ws-1");
        assert!(pending_approval_row(&a)["ruleId"].is_null());
        a.rule_id = Some("lr-1".into());
        assert_eq!(pending_approval_row(&a)["ruleId"], "lr-1");
        let back: PendingApproval =
            serde_json::from_str(&serde_json::to_string(&a).unwrap()).unwrap();
        assert_eq!(back.rule_id.as_deref(), Some("lr-1"));
        assert!(pending_approval_row(&a).get("similar").is_none());
    }

    /// The tool rides the poll row in camelCase (what the API's zod schema
    /// and every card surface read) and survives the store round trip.
    #[test]
    fn always_allow_tool_is_on_the_poll_row_and_survives_storage() {
        let mut a = make_approval("ap-1", "ws-1");
        assert!(pending_approval_row(&a)["alwaysAllowTool"].is_null());
        a.always_allow_tool = Some(common::always_allow_tool::AlwaysAllowTool {
            service_id: "conn-1".into(),
            tool_id: "update_record".into(),
        });
        assert_eq!(
            pending_approval_row(&a)["alwaysAllowTool"],
            serde_json::json!({ "serviceId": "conn-1", "toolId": "update_record" })
        );
        let back: PendingApproval =
            serde_json::from_str(&serde_json::to_string(&a).unwrap()).unwrap();
        assert_eq!(back.always_allow_tool, a.always_allow_tool);
    }

    /// Masking itself is `summary::mask_secrets`'s (tested there); this pins
    /// that the raw body applies it, and flags it.
    #[test]
    fn raw_body_masks_secret_named_fields_like_the_card_does() {
        let b = RawBody::from_bytes(br#"{"username":"ada","password":"hunter2"}"#).unwrap();
        assert!(b.redacted);
        assert_eq!(b.text, r#"{"username":"ada","password":"***"}"#);
    }

    #[test]
    fn raw_body_masks_a_secret_cut_off_by_truncation() {
        let mut body = br#"{"a":""#.to_vec();
        body.extend(std::iter::repeat_n(b'x', RAW_BODY_MAX - 20));
        body.extend_from_slice(br#"","token":"abcdefghijklmnopqrstuvwxyz0123456789"}"#);
        let b = RawBody::from_bytes(&body).unwrap();
        assert!(b.truncated);
        assert!(!b.text.contains("abcdefgh"), "partial secret leaked");
    }

    #[test]
    fn raw_body_keeps_text_verbatim() {
        let b = RawBody::from_bytes(br#"{"FirstName":"Test"}"#).unwrap();
        assert_eq!(b.text, r#"{"FirstName":"Test"}"#);
        assert!(!b.truncated && !b.binary && !b.redacted);
        assert_eq!(RawBody::from_bytes(b""), None);
    }

    #[test]
    fn raw_body_truncates_on_a_char_boundary() {
        // "é" is 2 bytes; the cut at RAW_BODY_MAX lands mid-char.
        let mut body = "a".repeat(RAW_BODY_MAX - 1).into_bytes();
        body.extend_from_slice("éééé".as_bytes());
        let b = RawBody::from_bytes(&body).unwrap();
        assert!(b.truncated && !b.binary);
        assert_eq!(b.text.len(), RAW_BODY_MAX - 1);
    }

    #[test]
    fn raw_body_flags_binary_without_shipping_it() {
        let b = RawBody::from_bytes(&[0xff, 0xfe, 0x00, 0x01]).unwrap();
        assert!(b.binary);
        assert!(b.text.is_empty());
    }

    #[test]
    fn raw_body_is_on_the_poll_row_only_when_present() {
        let mut a = make_approval("ap-1", "ws-1");
        assert!(pending_approval_row(&a).get("rawBody").unwrap().is_null());
        a.raw_body = RawBody::from_bytes(b"{}");
        assert_eq!(pending_approval_row(&a)["rawBody"]["text"], "{}");
    }

    /// A row says its command as it is shown, and what approving it covers.
    /// Nothing else of the command leaves the gateway.
    #[test]
    fn a_row_says_its_command_and_what_approving_it_covers() {
        let mut a = make_approval("ap-1", "ws-1");
        let row = pending_approval_row(&a);
        assert!(row["command"].is_null());
        assert_eq!(row["commandReadsOnly"], false);
        assert_eq!(row["commandOnly"], false);

        let command = |reads| command::Command {
            text: "aws s3 ls".to_string(),
            exact: "the-digest".to_string(),
            run: "the-run".to_string(),
            service: "the-service".to_string(),
            reads,
        };
        a.command = Some(command(true));
        let row = pending_approval_row(&a);
        assert_eq!(row["command"], "aws s3 ls");
        assert_eq!(row["commandReadsOnly"], true);
        let text = row.to_string();
        for inside in ["the-digest", "the-run", "the-service"] {
            assert!(!text.contains(inside), "{inside}");
        }

        a.command = Some(command(false));
        assert_eq!(pending_approval_row(&a)["commandReadsOnly"], false);
    }

    use super::*;

    async fn new_store() -> Arc<dyn ApprovalStore> {
        Arc::new(InMemoryApprovalStore::new())
    }

    /// A decision, as every reviewer click sends it.
    async fn submit_decision(
        store: &dyn ApprovalStore,
        id: &str,
        decision: ApprovalDecision,
        approved_by: Option<String>,
    ) -> bool {
        store
            .submit_outcome(
                TEST_ORG,
                "acc-1",
                id,
                DecisionOutcome {
                    decision,
                    approved_by,
                },
            )
            .await
    }

    const TEST_ORG: &str = "org-1";

    fn make_approval(id: &str, workspace_id: &str) -> PendingApproval {
        let now = unix_now();
        PendingApproval {
            id: id.to_string(),
            organization_id: TEST_ORG.to_string(),
            workspace_id: workspace_id.to_string(),
            session_id: "session-1".to_string(),
            session_name: "Test session".to_string(),
            method: "POST".to_string(),
            scheme: "https".to_string(),
            host: "api.example.com".to_string(),
            path: "/v1/send".to_string(),
            headers: HashMap::new(),
            body_preview: None,
            summary: None,
            raw_body: None,
            app: None,
            batch: None,
            rule_id: None,
            always_allow_tool: None,
            kept: None,
            command: None,
            created_at: now,
            expires_at: now + APPROVAL_TIMEOUT_SECS,
        }
    }

    fn make_expired_approval(id: &str, workspace_id: &str) -> PendingApproval {
        PendingApproval {
            id: id.to_string(),
            organization_id: TEST_ORG.to_string(),
            workspace_id: workspace_id.to_string(),
            session_id: "session-1".to_string(),
            session_name: "Test session".to_string(),
            method: "POST".to_string(),
            scheme: "https".to_string(),
            host: "api.example.com".to_string(),
            path: "/v1/send".to_string(),
            headers: HashMap::new(),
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
            expires_at: 1, // expired long ago
        }
    }

    #[tokio::test]
    async fn store_and_list_pending() {
        let store = new_store().await;
        let approval = make_approval("a1", "acc-1");

        let _ = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&approval).await.unwrap();

        let pending = store.list_pending(TEST_ORG, "acc-1").await;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, "a1");
    }

    #[tokio::test]
    async fn list_pending_filters_expired() {
        let store = new_store().await;
        let valid = make_approval("a1", "acc-1");
        let expired = make_expired_approval("a2", "acc-1");

        let _ = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&valid).await.unwrap();
        let _ = store.prepare_wait(TEST_ORG, "acc-1", "a2").await;
        store.store(&expired).await.unwrap();

        let pending = store.list_pending(TEST_ORG, "acc-1").await;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, "a1");
    }

    #[tokio::test]
    async fn get_pending_returns_single() {
        let store = new_store().await;
        let approval = make_approval("a1", "acc-1");

        let _ = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&approval).await.unwrap();

        assert!(store.get_pending(TEST_ORG, "acc-1", "a1").await.is_some());
        assert!(store
            .get_pending(TEST_ORG, "acc-1", "nonexistent")
            .await
            .is_none());
    }

    #[tokio::test]
    async fn get_pending_filters_expired() {
        let store = new_store().await;
        let expired = make_expired_approval("a1", "acc-1");

        let _ = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&expired).await.unwrap();

        assert!(store.get_pending(TEST_ORG, "acc-1", "a1").await.is_none());
    }

    #[tokio::test]
    async fn submit_decision_wakes_waiter() {
        let store = new_store().await;
        let approval = make_approval("a1", "acc-1");

        let rx = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&approval).await.unwrap();

        // Submit decision from another task
        let store2 = Arc::clone(&store);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            submit_decision(&*store2, "a1", ApprovalDecision::Approve, None).await;
        });

        let decision = rx.wait(Duration::from_secs(5)).await.unwrap();
        assert_eq!(
            decision.map(|o| o.decision),
            Some(ApprovalDecision::Approve)
        );
    }

    #[tokio::test]
    async fn submit_decision_delivers_approver() {
        let store = new_store().await;
        let approval = make_approval("a1", "acc-1");

        let rx = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&approval).await.unwrap();
        submit_decision(
            &*store,
            "a1",
            ApprovalDecision::Approve,
            Some("user-7".to_string()),
        )
        .await;

        let outcome = rx.wait(Duration::from_secs(5)).await.unwrap();
        assert_eq!(
            outcome,
            Some(DecisionOutcome {
                decision: ApprovalDecision::Approve,
                approved_by: Some("user-7".to_string()),
            })
        );
    }

    #[test]
    fn decision_outcome_wire_is_backward_compatible() {
        // A decision serializes as `{decision, approved_by}`, so an older
        // instance on a rolling deploy reads it unchanged...
        let plain = DecisionOutcome {
            decision: ApprovalDecision::Deny,
            approved_by: None,
        };
        assert_eq!(
            serde_json::to_string(&plain).unwrap(),
            r#"{"decision":"deny","approved_by":null}"#
        );
        // ...and a legacy `reason` key an older instance wrote is ignored.
        let legacy: DecisionOutcome =
            serde_json::from_str(r#"{"decision":"deny","reason":"superseded"}"#).unwrap();
        assert_eq!(legacy, plain);
    }

    #[tokio::test]
    async fn submit_deny_wakes_waiter() {
        let store = new_store().await;
        let approval = make_approval("a1", "acc-1");

        let rx = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&approval).await.unwrap();

        let store2 = Arc::clone(&store);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            submit_decision(&*store2, "a1", ApprovalDecision::Deny, None).await;
        });

        let decision = rx.wait(Duration::from_secs(5)).await.unwrap();
        assert_eq!(decision.map(|o| o.decision), Some(ApprovalDecision::Deny));
    }

    #[tokio::test]
    async fn timeout_returns_none() {
        let store = new_store().await;
        let approval = make_approval("a1", "acc-1");

        let rx = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&approval).await.unwrap();

        // No decision submitted — should timeout
        let decision = rx.wait(Duration::from_millis(100)).await.unwrap();
        assert_eq!(decision, None);
    }

    #[tokio::test]
    async fn cleanup_expiry_closes_waiter_without_fabricating_a_denial() {
        let store = InMemoryApprovalStore::new();
        let expired = make_expired_approval("expired", "acc-1");
        let valid = make_approval("valid", "acc-1");
        let expired_rx = store.prepare_wait(TEST_ORG, "acc-1", "expired").await;
        let valid_rx = store.prepare_wait(TEST_ORG, "acc-1", "valid").await;
        store.store(&expired).await.unwrap();
        store.store(&valid).await.unwrap();

        // Exercise the same helper as the background interval, without waiting
        // for wall-clock expiry or relying on a timer/cleanup race.
        cleanup_expired(&store, expired.expires_at);
        let outcome = tokio::time::timeout(
            Duration::from_secs(1),
            expired_rx.wait(Duration::from_secs(60)),
        )
        .await
        .expect("cleanup must immediately release the waiter");
        assert_eq!(outcome, Ok(None));
        assert!(!store.pending.contains_key("expired"));
        assert!(!store.decisions.contains_key("expired"));
        assert!(!submit_decision(&store, "expired", ApprovalDecision::Approve, None).await);
        assert!(store.pending.contains_key("valid"));
        assert!(submit_decision(&store, "valid", ApprovalDecision::Deny, None).await);
        assert_eq!(
            valid_rx.wait(Duration::from_secs(1)).await,
            Ok(Some(DecisionOutcome {
                decision: ApprovalDecision::Deny,
                approved_by: None,
            }))
        );
    }

    #[tokio::test]
    async fn different_accounts_isolated() {
        let store = new_store().await;
        let a1 = make_approval("a1", "acc-1");
        let a2 = make_approval("a2", "acc-2");

        let _ = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&a1).await.unwrap();
        let _ = store.prepare_wait(TEST_ORG, "acc-2", "a2").await;
        store.store(&a2).await.unwrap();

        let pending_1 = store.list_pending(TEST_ORG, "acc-1").await;
        assert_eq!(pending_1.len(), 1);
        assert_eq!(pending_1[0].id, "a1");

        let pending_2 = store.list_pending(TEST_ORG, "acc-2").await;
        assert_eq!(pending_2.len(), 1);
        assert_eq!(pending_2[0].id, "a2");
    }

    #[tokio::test]
    async fn remove_cleans_up() {
        let store = new_store().await;
        let approval = make_approval("a1", "acc-1");

        let _ = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&approval).await.unwrap();

        store.remove(TEST_ORG, "acc-1", "a1").await;

        assert!(store.get_pending(TEST_ORG, "acc-1", "a1").await.is_none());
        assert!(store.list_pending(TEST_ORG, "acc-1").await.is_empty());
    }

    #[tokio::test]
    async fn submit_decision_removes_pending() {
        let store = new_store().await;
        let approval = make_approval("a1", "acc-1");

        let _ = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&approval).await.unwrap();

        submit_decision(&*store, "a1", ApprovalDecision::Approve, None).await;

        assert!(store.get_pending(TEST_ORG, "acc-1", "a1").await.is_none());
    }

    #[tokio::test]
    async fn submit_decision_nonexistent_returns_false() {
        let store = new_store().await;
        let result = submit_decision(&*store, "nonexistent", ApprovalDecision::Approve, None).await;
        assert!(!result);
    }

    #[tokio::test]
    async fn subscription_wakes_when_an_approval_is_stored_later() {
        let store = new_store().await;
        let new_approval = store.subscribe_new(TEST_ORG, "acc-1").await;

        let store2 = Arc::clone(&store);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let approval = make_approval("a1", "acc-1");
            let _ = store2.prepare_wait(TEST_ORG, "acc-1", "a1").await;
            store2.store(&approval).await.unwrap();
        });

        assert!(new_approval.wait(Duration::from_secs(5)).await);
    }

    /// The lost-wakeup race of the approval long-poll, pinned without timing:
    /// a store that lands after the subscription opened but BEFORE anyone
    /// waits on it (the poll's list/wait gap) must still wake the wait. A
    /// subscribe that only happens after the empty list misses it and the
    /// poll sleeps its whole 30s window.
    #[tokio::test]
    async fn a_store_between_subscribe_and_wait_is_not_lost() {
        let store = new_store().await;
        let new_approval = store.subscribe_new(TEST_ORG, "acc-1").await;
        let new_for_org = store.subscribe_new_for_org(TEST_ORG).await;
        assert!(store.list_pending(TEST_ORG, "acc-1").await.is_empty());

        let approval = make_approval("a1", "acc-1");
        let _ = store.prepare_wait(TEST_ORG, "acc-1", "a1").await;
        store.store(&approval).await.unwrap();

        // A zero timeout: the notification must already be buffered.
        assert!(new_approval.wait(Duration::ZERO).await);
        assert!(new_for_org.wait(Duration::ZERO).await);
    }

    #[tokio::test]
    async fn subscription_times_out_without_a_store() {
        let store = new_store().await;
        let new_approval = store.subscribe_new(TEST_ORG, "acc-1").await;
        assert!(!new_approval.wait(Duration::from_millis(100)).await);
    }

    /// The cleanup runs every 30 seconds, and a poll waits up to 30: it must
    /// not wake the polls that wait, for a workspace or for an organization.
    /// Pinned on the prune step itself, without a timer.
    #[tokio::test]
    async fn cleanup_leaves_a_waiting_subscription_alone() {
        let store = InMemoryApprovalStore::new();
        let new_approval = store.subscribe_new(TEST_ORG, "acc-1").await;
        let new_for_org = store.subscribe_new_for_org(TEST_ORG).await;
        let still_heard = store.subscribe_new(TEST_ORG, "acc-1").await;

        prune_idle_notifiers(&store);

        assert!(!new_approval.wait(Duration::ZERO).await);
        assert!(!new_for_org.wait(Duration::ZERO).await);
        // An approval stored after the cleanup still reaches a subscription
        // opened before it.
        store.store(&make_approval("a1", "acc-1")).await.unwrap();
        assert!(still_heard.wait(Duration::ZERO).await);
    }

    /// What bounds the map: a channel nobody is subscribed to goes, whether
    /// or not its workspace has approvals pending.
    #[tokio::test]
    async fn cleanup_drops_the_channels_nobody_waits_on() {
        let store = InMemoryApprovalStore::new();
        drop(store.subscribe_new(TEST_ORG, "acc-1").await);
        drop(store.subscribe_new_for_org(TEST_ORG).await);
        store.store(&make_approval("a1", "acc-1")).await.unwrap();
        let waiting = store.subscribe_new(TEST_ORG, "acc-2").await;

        prune_idle_notifiers(&store);

        assert_eq!(store.new_notify.len(), 1);
        assert!(store.new_notify.contains_key(&format!("{TEST_ORG}:acc-2")));
        drop(waiting);
        prune_idle_notifiers(&store);
        assert!(store.new_notify.is_empty());
    }

    #[tokio::test]
    async fn subscription_ignores_other_workspaces_and_orgs() {
        let store = new_store().await;
        let new_approval = store.subscribe_new(TEST_ORG, "acc-1").await;
        let new_for_org = store.subscribe_new_for_org(TEST_ORG).await;

        let elsewhere = make_approval("a1", "acc-2");
        let _ = store.prepare_wait(TEST_ORG, "acc-2", "a1").await;
        store.store(&elsewhere).await.unwrap();
        let other_org = make_approval_in_org("a2", "org-2", "acc-1");
        let _ = store.prepare_wait("org-2", "acc-1", "a2").await;
        store.store(&other_org).await.unwrap();

        assert!(!new_approval.wait(Duration::ZERO).await);
        // The org subscription hears its own org's other workspace only.
        assert!(new_for_org.wait(Duration::ZERO).await);
        let new_for_other_org = store.subscribe_new_for_org("org-3").await;
        store.store(&other_org).await.unwrap();
        assert!(!new_for_other_org.wait(Duration::ZERO).await);
    }

    // ── Org-scoped listing / long-poll ──────────────────────────────────────

    fn make_approval_in_org(id: &str, org_id: &str, workspace_id: &str) -> PendingApproval {
        PendingApproval {
            organization_id: org_id.to_string(),
            ..make_approval(id, workspace_id)
        }
    }

    #[tokio::test]
    async fn list_pending_for_org_unions_workspaces() {
        let store = new_store().await;
        let a1 = make_approval("a1", "ws-1");
        let a2 = make_approval("a2", "ws-2");

        let _ = store.prepare_wait(TEST_ORG, "ws-1", "a1").await;
        store.store(&a1).await.unwrap();
        let _ = store.prepare_wait(TEST_ORG, "ws-2", "a2").await;
        store.store(&a2).await.unwrap();

        let mut pending = store.list_pending_for_org(TEST_ORG).await;
        pending.sort_by(|a, b| a.id.cmp(&b.id));
        assert_eq!(pending.len(), 2);
        assert_eq!((&*pending[0].id, &*pending[0].workspace_id), ("a1", "ws-1"));
        assert_eq!((&*pending[1].id, &*pending[1].workspace_id), ("a2", "ws-2"));
    }

    #[tokio::test]
    async fn list_pending_for_org_isolates_orgs() {
        let store = new_store().await;
        let mine = make_approval_in_org("a1", "org-1", "ws-1");
        let other = make_approval_in_org("a2", "org-2", "ws-9");

        let _ = store.prepare_wait("org-1", "ws-1", "a1").await;
        store.store(&mine).await.unwrap();
        let _ = store.prepare_wait("org-2", "ws-9", "a2").await;
        store.store(&other).await.unwrap();

        let pending = store.list_pending_for_org("org-1").await;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, "a1");
    }

    #[tokio::test]
    async fn list_pending_for_org_filters_expired() {
        let store = new_store().await;
        let valid = make_approval("a1", "ws-1");
        let expired = make_expired_approval("a2", "ws-2");

        let _ = store.prepare_wait(TEST_ORG, "ws-1", "a1").await;
        store.store(&valid).await.unwrap();
        let _ = store.prepare_wait(TEST_ORG, "ws-2", "a2").await;
        store.store(&expired).await.unwrap();

        let pending = store.list_pending_for_org(TEST_ORG).await;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, "a1");
    }

    #[tokio::test]
    async fn org_subscription_wakes_on_a_store_in_any_workspace() {
        let store = new_store().await;
        let new_for_org = store.subscribe_new_for_org(TEST_ORG).await;

        let store2 = Arc::clone(&store);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let approval = make_approval("a1", "ws-7");
            let _ = store2.prepare_wait(TEST_ORG, "ws-7", "a1").await;
            store2.store(&approval).await.unwrap();
        });

        assert!(new_for_org.wait(Duration::from_secs(5)).await);
    }
}

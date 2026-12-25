//! Shared telemetry types and utilities: the event types, the channel, and
//! the flush plumbing. The crate root owns the sinks and re-exports
//! [`RequestEvent`] and [`on_request`].

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

// Re-exported: crates that build events need it without depending on `common`.
pub use common::service_ref::ServiceRef;
use tokio::sync::{mpsc, watch};

pub const FLUSH_INTERVAL_SECS: u64 = 5;
pub const FLUSH_BATCH_SIZE: usize = 500;
pub const CHANNEL_CAPACITY: usize = 10_000;
const MAX_PATH_LEN: usize = 2048;

/// How long an injected request's event may wait for channel space before
/// it is dropped. A non-injected event never waits.
pub const INJECTED_EVENT_WAIT: Duration = Duration::from_millis(50);
/// At most this many injected events wait at once; past it they are dropped
/// and counted, so a stuck flush loop cannot pile up waiting tasks.
const MAX_WAITING_EVENTS: usize = 1_024;
/// The dropped-events warn line goes out at most this often.
const DROP_WARN_INTERVAL: Duration = Duration::from_secs(60);

/// What a [`RequestDecision::DestinationRefused`] row is attributed to in the
/// activity feed's "Blocked by" slot. Not a policy rule: the destination
/// guard is fixed behavior, so the name says so instead of pretending a
/// rule exists.
pub const DESTINATION_GUARD_RULE_NAME: &str = "Non-public destination";

/// What a [`RequestDecision::CleartextRefused`] row is attributed to in the
/// "Blocked by" slot: fixed behavior, naming no service.
pub const CLEARTEXT_GUARD_RULE_NAME: &str = "Plain HTTP";

pub enum RequestDecision {
    Allowed,
    Blocked {
        rule_name: String,
    },
    RateLimited {
        rule_name: String,
    },
    ApprovalPending {
        approval_id: String,
        triggered_at: String,
        /// Whether the approval card came from the readable fallback (no
        /// app summarizer knew the request), logged so the fallback rate
        /// can be tracked.
        generic_card: bool,
    },
    ApprovalDenied {
        approval_id: String,
        reason: String,
        triggered_at: String,
        resolved_at: String,
        /// The user who denied, or `None` when nobody decided (expiry,
        /// store failure, restart) or the decision carried no attribution.
        approved_by: Option<String>,
    },
    ApprovalApproved {
        approval_id: String,
        triggered_at: String,
        resolved_at: String,
        /// The user who approved the request.
        approved_by: Option<String>,
    },
    /// The call's agent took it back while it was kept: it cancelled it, or
    /// replaced it with another. Nothing was sent, and no person decided.
    ApprovalCancelled {
        approval_id: String,
        triggered_at: String,
        resolved_at: String,
    },
    BlockedByDefaultPolicy,
    /// The upstream refused an uncredentialed request and the gateway
    /// answered with its own guidance (`no_service`, `not_in_session`,
    /// `credential_unavailable`,
    /// `service_host_mismatch`). Its own variant, not `Allowed`, so the
    /// request log keeps the row: an un-injected Allowed event is dropped by
    /// design, which made these failures invisible in the activity feed.
    /// `error` is the guidance error code the agent received.
    NeedsConnection {
        error: String,
    },
    /// The destination guard refused the request: the host resolved only to
    /// non-public addresses the operator has not allowed (`proxy::egress`).
    /// Nothing was dialed. Its own variant so the activity feed shows the
    /// refusal as a block attributed to the guard, not a plain 403.
    DestinationRefused,
    /// A plain `http://` request that would have carried a credential not
    /// allowed over clear text. Nothing was dialed.
    CleartextRefused,
    /// An open-lane CONNECT (`proxy::tunnel`): the client's bytes were relayed
    /// to the host untouched, so there was no request to log; this is the
    /// one row the tunnel leaves, written when it closes, with how much
    /// crossed in each direction. Its own variant so `keeps_event` persists
    /// it: an un-injected `Allowed` row is dropped by design, and a tunnel
    /// that left no trace would be the open relay the token check exists to
    /// prevent.
    Tunneled {
        bytes_up: u64,
        bytes_down: u64,
    },
}

impl RequestDecision {
    /// The request log's `decision` column: `allowed`, `blocked`, `approval`
    /// or `rate_limited`. `extra_data.decision` keeps the finer word.
    #[must_use]
    pub fn column(&self) -> &'static str {
        match self {
            // The policy let these through: a guidance answer is about the
            // credential, a tunnel about the lane, never a refusal by rule.
            Self::Allowed | Self::NeedsConnection { .. } | Self::Tunneled { .. } => "allowed",
            Self::Blocked { .. }
            | Self::BlockedByDefaultPolicy
            | Self::DestinationRefused
            | Self::CleartextRefused => "blocked",
            Self::RateLimited { .. } => "rate_limited",
            Self::ApprovalPending { .. }
            | Self::ApprovalDenied { .. }
            | Self::ApprovalApproved { .. }
            | Self::ApprovalCancelled { .. } => "approval",
        }
    }
}

pub struct RequestEvent {
    pub org_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub session_name: String,
    pub method: String,
    pub host: String,
    pub path: String,
    pub provider: String,
    pub status: u16,
    pub latency_ms: u32,
    pub injection_count: u16,
    pub timestamp: String,
    pub injected: bool,
    pub decision: RequestDecision,
    pub connection_label: Option<String>,
    pub existing_log_id: Option<String>,
    pub log_id: Option<String>,
    /// The v2 policy rule that decided this request (rule- or default-decided).
    /// `None` for plain allows.
    pub matched_rule: Option<policy::MatchedRule>,
    /// A database statement this row is about, literals already replaced by
    /// placeholders (`dbproxy`). Recorded in the request log's `extra_data`
    /// only; never sent to analytics. `None` on every HTTP row.
    pub statement: Option<String>,
    /// The services whose values this request carried: the refs of the rules
    /// that applied, deduplicated, in order. Ids only, copied out of the
    /// rules: an event never holds a rule (or a value).
    pub service_refs: Vec<ServiceRef>,
    /// A selected secret for the host could not be produced, so the request
    /// went out without it (`extra_data.credential_unavailable`). Never says
    /// which secret or why.
    pub credential_unavailable: bool,
}

/// Common telemetry fields for a proxied request, filled by the forward path
/// and consumed by [`RequestMeta::into_event`]. Lives here (not in the gateway
/// hooks) so every crate that records a request builds events the same way.
pub struct RequestMeta {
    pub org_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub session_name: String,
    pub method: String,
    pub host: String,
    pub path: String,
    pub provider: String,
    pub status: u16,
    pub latency_ms: u32,
    pub injection_count: u16,
    pub timestamp: String,
    pub injected: bool,
    pub connection_label: Option<String>,
    pub existing_log_id: Option<String>,
    pub decision: Option<RequestDecision>,
    /// The v2 rule that decided this (allowed) request, when the new engine is
    /// authoritative — threaded to telemetry for "decided by rule X".
    pub matched_rule: Option<policy::MatchedRule>,
    /// See [`RequestEvent::statement`].
    pub statement: Option<String>,
    /// See [`RequestEvent::service_refs`].
    pub service_refs: Vec<ServiceRef>,
    /// See [`RequestEvent::credential_unavailable`].
    pub credential_unavailable: bool,
}

impl RequestMeta {
    /// Build the telemetry event for this request. The single mapping point.
    pub fn into_event(self) -> RequestEvent {
        RequestEvent {
            org_id: self.org_id,
            workspace_id: self.workspace_id,
            session_id: self.session_id,
            session_name: self.session_name,
            method: self.method,
            host: self.host,
            path: self.path,
            provider: self.provider,
            status: self.status,
            latency_ms: self.latency_ms,
            injection_count: self.injection_count,
            timestamp: self.timestamp,
            injected: self.injected,
            decision: self.decision.unwrap_or(RequestDecision::Allowed),
            connection_label: self.connection_label,
            existing_log_id: self.existing_log_id,
            log_id: None,
            matched_rule: self.matched_rule,
            statement: self.statement,
            service_refs: self.service_refs,
            credential_unavailable: self.credential_unavailable,
        }
    }
}

pub static SENDER: OnceLock<mpsc::Sender<RequestEvent>> = OnceLock::new();

/// Events lost because the channel stayed full, and when that was last said.
/// One per process ([`DROPS`]); its own type so the tests can own one.
pub struct DropCounter {
    total: AtomicU64,
    waiting: AtomicUsize,
    log: Mutex<DropLog>,
}

struct DropLog {
    since_warn: u64,
    last_warn: Option<Instant>,
}

impl DropCounter {
    pub const fn new() -> Self {
        Self {
            total: AtomicU64::new(0),
            waiting: AtomicUsize::new(0),
            log: Mutex::new(DropLog {
                since_warn: 0,
                last_warn: None,
            }),
        }
    }

    /// Every event dropped since the process started.
    #[must_use]
    pub fn total(&self) -> u64 {
        self.total.load(Ordering::Relaxed)
    }

    /// Count one drop. Returns the count to warn about when a warn line is
    /// due: the first drop, then at most once per [`DROP_WARN_INTERVAL`],
    /// with every drop since the last line.
    fn record(&self, now: Instant) -> Option<u64> {
        self.total.fetch_add(1, Ordering::Relaxed);
        let mut log = self.log.lock().unwrap_or_else(|e| e.into_inner());
        log.since_warn += 1;
        let due = log
            .last_warn
            .is_none_or(|at| now.duration_since(at) >= DROP_WARN_INTERVAL);
        if !due {
            return None;
        }
        log.last_warn = Some(now);
        Some(std::mem::take(&mut log.since_warn))
    }

    fn dropped(&self, injected: bool) {
        if let Some(count) = self.record(Instant::now()) {
            // Counts only: no host, path or id of the lost request.
            tracing::warn!(
                dropped = count,
                total = self.total(),
                injected,
                "telemetry channel full: request log events dropped"
            );
        }
    }
}

impl Default for DropCounter {
    fn default() -> Self {
        Self::new()
    }
}

pub static DROPS: DropCounter = DropCounter::new();

tokio::task_local! {
    /// The row of the call being sent ([`as_row`]).
    static OWN_ROW: String;
}

/// Run `send`: the gateway's own send of a call that has its row in the
/// request log already, `log_id`, opened when the call was kept for a
/// person's approval.
///
/// While it runs, [`on_request`] writes that row and no other. A call is
/// refused on its way by many hands (a rule, the destination guard, a
/// credential not allowed over clear text), and each records its refusal as
/// it does for any request: a second row for the one call, counted twice.
/// Here that row is not written. Whoever sends the call closes its own row
/// with the refusal.
///
/// It holds for what `send` awaits, not for a task it spawns.
pub async fn as_row<F: std::future::Future>(log_id: String, send: F) -> F::Output {
    OWN_ROW.scope(log_id, send).await
}

/// Whether `event` would be a second row for a call that has one
/// ([`as_row`]).
fn is_second_row(event: &RequestEvent) -> bool {
    OWN_ROW
        .try_with(|own| event.existing_log_id.as_deref() != Some(own.as_str()))
        .unwrap_or(false)
}

/// Record a request event, without ever blocking the caller.
///
/// A full channel drops a non-injected event at once. An injected event gets
/// [`INJECTED_EVENT_WAIT`] more on a spawned task: the callers are sync code
/// on tokio worker threads, which must never block, and a spawned send
/// leaves the request itself undelayed. Every drop is counted ([`DROPS`]).
///
/// The send of a call that has a row writes no other ([`as_row`]).
pub fn on_request(mut event: RequestEvent) {
    if is_second_row(&event) {
        return;
    }
    if let Some(tx) = SENDER.get() {
        // A path can carry raw UTF-8, so cut on a character boundary.
        let cut = event.path.floor_char_boundary(MAX_PATH_LEN);
        event.path.truncate(cut);
        enqueue(
            tx,
            event,
            tokio::runtime::Handle::try_current().ok().as_ref(),
            &DROPS,
            INJECTED_EVENT_WAIT,
        );
    }
}

/// [`on_request`] with its channel, runtime, counter and wait passed in.
fn enqueue(
    tx: &mpsc::Sender<RequestEvent>,
    event: RequestEvent,
    runtime: Option<&tokio::runtime::Handle>,
    drops: &'static DropCounter,
    wait: Duration,
) {
    let event = match tx.try_send(event) {
        Ok(()) => return,
        // The flush loop is gone (shutdown): nothing would ever read it.
        Err(mpsc::error::TrySendError::Closed(_)) => return,
        Err(mpsc::error::TrySendError::Full(event)) => event,
    };
    let injected = event.injected;
    let Some(runtime) = runtime.filter(|_| injected) else {
        drops.dropped(injected);
        return;
    };
    if drops.waiting.fetch_add(1, Ordering::AcqRel) >= MAX_WAITING_EVENTS {
        drops.waiting.fetch_sub(1, Ordering::AcqRel);
        drops.dropped(injected);
        return;
    }
    let tx = tx.clone();
    runtime.spawn(async move {
        let sent = tx.send_timeout(event, wait).await;
        drops.waiting.fetch_sub(1, Ordering::AcqRel);
        if let Err(mpsc::error::SendTimeoutError::Timeout(_)) = sent {
            drops.dropped(true);
        }
    });
}

/// Signals the flush loop to drain and exit. A watch rather than a flag: the
/// loop parks inside `rx.recv()`, and only something that can *wake* it will
/// do — a bare `AtomicBool` would go unnoticed until the poll interval expired.
static FLUSH_DOWN: OnceLock<watch::Sender<bool>> = OnceLock::new();

/// The flush task, so shutdown can wait for it to finish rather than guess.
static FLUSH_TASK: Mutex<Option<tokio::task::JoinHandle<()>>> = Mutex::new(None);

fn flush_down_tx() -> &'static watch::Sender<bool> {
    FLUSH_DOWN.get_or_init(|| watch::channel(false).0)
}

/// Spawn the flush loop, keeping its handle for [`shutdown`].
///
/// The crate root's `init` calls this instead of `tokio::spawn`, which is what
/// makes the loop drainable.
pub fn spawn_flush_loop<F>(flush_loop: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    *FLUSH_TASK.lock().expect("telemetry flush task") = Some(tokio::spawn(flush_loop));
}

/// Fill the buffer with whatever is already queued, without waiting.
fn fill(rx: &mut mpsc::Receiver<RequestEvent>, buffer: &mut Vec<RequestEvent>) {
    while buffer.len() < FLUSH_BATCH_SIZE {
        match rx.try_recv() {
            Ok(ev) => buffer.push(ev),
            Err(_) => break,
        }
    }
}

/// Drain available events from the channel into the buffer.
/// Returns `false` when there is nothing more to flush and the loop should end.
///
/// The buffer is always empty on entry (the flush loop drains and clears it
/// before looping), so during shutdown this returns `true` for the final
/// non-empty batch and `false` on the call after it — which is what lets the
/// loop exit through its `break`.
#[must_use]
pub async fn collect_batch(
    rx: &mut mpsc::Receiver<RequestEvent>,
    buffer: &mut Vec<RequestEvent>,
) -> bool {
    let mut down = flush_down_tx().subscribe();

    if !*down.borrow() {
        tokio::select! {
            maybe = tokio::time::timeout(
                std::time::Duration::from_secs(FLUSH_INTERVAL_SECS),
                rx.recv(),
            ) => {
                return match maybe {
                    Ok(Some(event)) => {
                        buffer.push(event);
                        fill(rx, buffer);
                        true
                    }
                    Ok(None) => false,
                    Err(_) => true,
                };
            }
            _ = down.wait_for(|&down| down) => {}
        }
    }

    fill(rx, buffer);
    !buffer.is_empty()
}

/// Flush everything still buffered, then wait for the loop to finish.
///
/// Called after the connection drain, never at signal time: connections emit
/// their last events *while* they finish, and those are exactly the ones worth
/// saving — including the responses shutdown itself generates.
pub async fn shutdown(deadline: std::time::Duration) {
    // `send_replace`, not `send`: between batches no receiver exists, and
    // `send` would drop the flag the next `collect_batch` reads.
    flush_down_tx().send_replace(true);

    let handle = FLUSH_TASK.lock().expect("telemetry flush task").take();
    let Some(mut handle) = handle else {
        return;
    };

    if tokio::time::timeout(deadline, &mut handle).await.is_err() {
        tracing::warn!("telemetry flush did not finish before the deadline");
        handle.abort();
    }
}

/// Pre-extracted column vectors for batch INSERT into `request_logs`.
/// Accepts `&[&RequestEvent]` so callers can filter before extracting.
pub struct BatchColumns {
    pub ids: Vec<String>,
    pub workspace_ids: Vec<String>,
    pub session_ids: Vec<String>,
    pub methods: Vec<String>,
    pub hosts: Vec<String>,
    pub paths: Vec<String>,
    pub providers: Vec<String>,
    pub statuses: Vec<i32>,
    pub latencies: Vec<i32>,
    pub injections: Vec<i32>,
    pub matched_rule_logical_ids: Vec<Option<String>>,
    /// One `{id,id}` Postgres array literal per row (UNNEST cannot bind a
    /// `text[][]` of ragged rows, so each row's array travels as text).
    pub service_ids: Vec<String>,
    pub decisions: Vec<String>,
}

/// A Postgres array literal of `ids`, each element quoted and escaped.
#[must_use]
pub fn pg_text_array(ids: &[ServiceRef]) -> String {
    let mut out = String::from("{");
    for (i, service) in ids.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('"');
        for c in service.id.chars() {
            if c == '"' || c == '\\' {
                out.push('\\');
            }
            out.push(c);
        }
        out.push('"');
    }
    out.push('}');
    out
}

pub fn extract_columns(events: &[&RequestEvent]) -> BatchColumns {
    BatchColumns {
        ids: events
            .iter()
            .map(|e| {
                e.log_id
                    .clone()
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
            })
            .collect(),
        workspace_ids: events.iter().map(|e| e.workspace_id.clone()).collect(),
        session_ids: events.iter().map(|e| e.session_id.clone()).collect(),
        methods: events.iter().map(|e| e.method.clone()).collect(),
        hosts: events.iter().map(|e| e.host.clone()).collect(),
        paths: events.iter().map(|e| e.path.clone()).collect(),
        providers: events.iter().map(|e| e.provider.clone()).collect(),
        statuses: events.iter().map(|e| e.status as i32).collect(),
        latencies: events.iter().map(|e| e.latency_ms as i32).collect(),
        injections: events.iter().map(|e| e.injection_count as i32).collect(),
        matched_rule_logical_ids: events
            .iter()
            .map(|e| e.matched_rule.as_ref().map(|m| m.logical_id.clone()))
            .collect(),
        service_ids: events
            .iter()
            .map(|e| pg_text_array(&e.service_refs))
            .collect(),
        decisions: events
            .iter()
            .map(|e| e.decision.column().to_string())
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The send of a call that has a row writes that row and no other: not
    /// a new one, and not another call's. Outside such a send every row is
    /// written.
    #[tokio::test]
    async fn the_send_of_a_call_that_has_a_row_writes_no_other() {
        let naming = |row: Option<&str>| RequestEvent {
            existing_log_id: row.map(str::to_string),
            ..base_event()
        };
        let (new, own, other) = (naming(None), naming(Some("row-1")), naming(Some("row-2")));

        for event in [&new, &own, &other] {
            assert!(!is_second_row(event), "no call is being sent here");
        }
        as_row("row-1".to_string(), async {
            assert!(is_second_row(&new), "a new row");
            assert!(is_second_row(&other), "another call's row");
            assert!(!is_second_row(&own), "its own row");
            // What the send awaits is the send.
            tokio::task::yield_now().await;
            assert!(is_second_row(&new), "after a wait");
        })
        .await;
        assert!(!is_second_row(&new), "the send is over");
    }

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
            decision: RequestDecision::Allowed,
            connection_label: None,
            existing_log_id: None,
            log_id: None,
            matched_rule: None,
            statement: None,
            service_refs: Vec::new(),
            credential_unavailable: false,
        }
    }

    #[test]
    fn on_request_truncates_long_paths() {
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        SENDER.set(tx).ok();
        let mut ev = base_event();
        ev.path = "x".repeat(MAX_PATH_LEN + 100);
        on_request(ev);
        let received = rx.try_recv().unwrap();
        assert_eq!(received.path.len(), MAX_PATH_LEN);

        let mut ev = base_event();
        ev.path = format!("/{}", "é".repeat(MAX_PATH_LEN));
        on_request(ev);
        let received = rx.try_recv().unwrap();
        assert_eq!(received.path.len(), MAX_PATH_LEN - 1);
    }

    /// Each test owns its counter, so parallel tests never share a count.
    fn counter() -> &'static DropCounter {
        Box::leak(Box::new(DropCounter::new()))
    }

    fn full_channel() -> (mpsc::Sender<RequestEvent>, mpsc::Receiver<RequestEvent>) {
        let (tx, rx) = mpsc::channel(1);
        tx.try_send(base_event()).expect("fill");
        (tx, rx)
    }

    #[tokio::test]
    async fn a_full_channel_drops_an_injected_event_after_the_wait() {
        let (tx, _rx) = full_channel();
        let drops = counter();
        let wait = Duration::from_millis(50);
        let started = Instant::now();
        enqueue(
            &tx,
            base_event(),
            Some(&tokio::runtime::Handle::current()),
            drops,
            wait,
        );
        // The caller returned at once: the wait is on a spawned task.
        assert!(started.elapsed() < Duration::from_millis(20));
        assert_eq!(drops.total(), 0, "not dropped before the wait");
        while drops.total() == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
            assert!(started.elapsed() < Duration::from_secs(2), "never dropped");
        }
        assert!(started.elapsed() >= wait, "{:?}", started.elapsed());
        assert_eq!(drops.waiting.load(Ordering::Acquire), 0);
    }

    #[tokio::test]
    async fn an_injected_event_that_gets_space_in_time_is_kept() {
        let (tx, mut rx) = full_channel();
        let drops = counter();
        let mut ev = base_event();
        ev.path = "/second".into();
        enqueue(
            &tx,
            ev,
            Some(&tokio::runtime::Handle::current()),
            drops,
            Duration::from_millis(500),
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(rx.recv().await.expect("first").path, "/v1/messages");
        let second = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("in time")
            .expect("second");
        assert_eq!(second.path, "/second");
        assert_eq!(drops.total(), 0);
    }

    #[tokio::test]
    async fn a_non_injected_event_is_dropped_at_once() {
        let (tx, _rx) = full_channel();
        let drops = counter();
        let mut ev = base_event();
        ev.injected = false;
        enqueue(
            &tx,
            ev,
            Some(&tokio::runtime::Handle::current()),
            drops,
            Duration::from_secs(5),
        );
        assert_eq!(drops.total(), 1);
        assert_eq!(drops.waiting.load(Ordering::Acquire), 0, "nothing waits");
    }

    #[test]
    fn outside_a_runtime_an_injected_event_is_dropped_at_once() {
        let (tx, _rx) = full_channel();
        let drops = counter();
        enqueue(&tx, base_event(), None, drops, Duration::from_secs(5));
        assert_eq!(drops.total(), 1);
    }

    #[tokio::test]
    async fn past_the_waiting_cap_an_injected_event_is_dropped_at_once() {
        let (tx, _rx) = full_channel();
        let drops = counter();
        drops.waiting.store(MAX_WAITING_EVENTS, Ordering::Release);
        enqueue(
            &tx,
            base_event(),
            Some(&tokio::runtime::Handle::current()),
            drops,
            Duration::from_secs(5),
        );
        assert_eq!(drops.total(), 1);
        assert_eq!(drops.waiting.load(Ordering::Acquire), MAX_WAITING_EVENTS);
    }

    #[test]
    fn the_warn_line_is_rate_limited_and_carries_the_count() {
        let drops = counter();
        let t0 = Instant::now();
        assert_eq!(drops.record(t0), Some(1), "the first drop is said");
        assert_eq!(drops.record(t0 + Duration::from_secs(1)), None);
        assert_eq!(drops.record(t0 + Duration::from_secs(59)), None);
        // A minute on, one line with every drop since the last.
        assert_eq!(drops.record(t0 + Duration::from_secs(60)), Some(3));
        assert_eq!(drops.record(t0 + Duration::from_secs(61)), None);
        assert_eq!(drops.total(), 5);
    }

    #[test]
    fn the_decision_column_uses_the_four_words() {
        let rule = || "r".to_string();
        let approval = || "a".to_string();
        let cases = [
            (RequestDecision::Allowed, "allowed"),
            (
                RequestDecision::NeedsConnection { error: "e".into() },
                "allowed",
            ),
            (
                RequestDecision::Tunneled {
                    bytes_up: 1,
                    bytes_down: 2,
                },
                "allowed",
            ),
            (RequestDecision::Blocked { rule_name: rule() }, "blocked"),
            (RequestDecision::BlockedByDefaultPolicy, "blocked"),
            (RequestDecision::DestinationRefused, "blocked"),
            (RequestDecision::CleartextRefused, "blocked"),
            (
                RequestDecision::RateLimited { rule_name: rule() },
                "rate_limited",
            ),
            (
                RequestDecision::ApprovalPending {
                    approval_id: approval(),
                    triggered_at: approval(),
                    generic_card: false,
                },
                "approval",
            ),
            (
                RequestDecision::ApprovalDenied {
                    approval_id: approval(),
                    reason: approval(),
                    triggered_at: approval(),
                    resolved_at: approval(),
                    approved_by: None,
                },
                "approval",
            ),
            (
                RequestDecision::ApprovalApproved {
                    approval_id: approval(),
                    triggered_at: approval(),
                    resolved_at: approval(),
                    approved_by: None,
                },
                "approval",
            ),
            (
                RequestDecision::ApprovalCancelled {
                    approval_id: approval(),
                    triggered_at: approval(),
                    resolved_at: approval(),
                },
                "approval",
            ),
        ];
        for (decision, word) in cases {
            assert_eq!(decision.column(), word);
        }
    }

    #[test]
    fn the_columns_carry_ids_session_and_decision() {
        let mut ev = base_event();
        ev.service_refs = vec![ServiceRef::secret("s1"), ServiceRef::app_connection("c1")];
        ev.decision = RequestDecision::Blocked {
            rule_name: "r".into(),
        };
        let plain = base_event();
        let c = extract_columns(&[&ev, &plain]);
        assert_eq!(c.service_ids, vec![r#"{"s1","c1"}"#, "{}"]);
        assert_eq!(
            c.session_ids,
            vec!["session_1".to_string(), "session_1".to_string()]
        );
        assert_eq!(c.decisions, vec!["blocked", "allowed"]);
    }

    #[test]
    fn an_array_literal_escapes_quotes_and_backslashes() {
        let ids = [ServiceRef::secret(r#"a"b\c"#), ServiceRef::secret("d,e")];
        assert_eq!(pg_text_array(&ids), r#"{"a\"b\\c","d,e"}"#);
    }

    /// `shutdown` runs between batches, when no `collect_batch` holds a
    /// receiver. The next batch must still see the flag and end at once, not
    /// sleep out a full flush interval. Fails if `shutdown` uses `send`.
    ///
    /// The only test that touches the process-wide flag: nothing else here
    /// calls `collect_batch`, so raising it for good leaks into no other test.
    #[tokio::test]
    async fn a_shutdown_between_batches_ends_the_next_batch_at_once() {
        shutdown(std::time::Duration::from_millis(10)).await;

        let (_tx, mut rx) = mpsc::channel::<RequestEvent>(1);
        let mut buffer = Vec::new();
        let more = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            collect_batch(&mut rx, &mut buffer),
        )
        .await
        .expect("collect_batch must see the flag that shutdown raised");
        assert!(!more);
    }
}

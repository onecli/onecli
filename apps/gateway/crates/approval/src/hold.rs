//! Holding one request for a human decision, the same way on every lane.
//!
//! A held request goes through four steps that must happen in this order, or
//! a decision or a cleanup is lost:
//!
//! 1. open the decision waiter BEFORE the approval is visible, so a reviewer
//!    who answers within milliseconds still reaches it;
//! 2. arm a cleanup guard BEFORE storing, so an agent that disconnects while
//!    held never leaves a card approvable into nothing;
//! 3. store the approval, which is what makes it visible;
//! 4. wait for the decision, its expiry, or the gateway's own shutdown.
//!
//! [`hold`] owns those steps. What a lane does around them (the telemetry row
//! for each step, the answer it gives the agent) stays with the lane: the
//! HTTP forward path answers in JSON, a database session answers in its own
//! wire protocol.

use std::sync::Arc;
use std::time::Duration;

use tracing::warn;

use crate::{
    ApprovalDecision, ApprovalGuard, ApprovalStore, DecisionWaitError, OnDropped, PendingApproval,
    APPROVAL_TIMEOUT_SECS,
};

/// How a held request ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HoldOutcome {
    /// A reviewer approved.
    Approved {
        /// Who, when the decision carried it.
        approved_by: Option<String>,
        /// They approved the whole command the request belongs to
        /// ([`crate::command`]), so the rest of its run goes under that
        /// pass and needs no other.
        command: bool,
    },
    /// The request must not run.
    Rejected {
        rejection: Rejection,
        /// The reviewer who declined, when one did and was attributed.
        decided_by: Option<String>,
    },
    /// The approval could not be stored: nothing was held, nobody saw it.
    StoreUnavailable,
    /// The decision could not be read back (a store transport failure). The
    /// request was not run, and must not be: nobody approved it.
    WaitFailed(DecisionWaitError),
    /// The gateway began shutting down with nobody having decided. The
    /// approval was withdrawn, so the agent may retry on another instance.
    ShuttingDown,
    /// The caller's own watch ended the wait: what the request was held for
    /// has stopped (its agent session ended, ran out or is paused). Nobody
    /// decided, and the
    /// request must not run.
    Withdrawn,
}

/// Why a held request may not run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejection {
    /// A reviewer declined.
    Declined,
    /// Nobody decided within [`APPROVAL_TIMEOUT_SECS`].
    Expired,
}

impl Rejection {
    /// The reason recorded on the request's telemetry row.
    #[must_use]
    pub fn telemetry_reason(self) -> &'static str {
        match self {
            Self::Declined => "denied",
            Self::Expired => "timed out",
        }
    }
}

/// Hold `approval` until a human decides, it expires, the gateway shuts
/// down, or `withdrawn` completes (the caller's watch on whatever the request
/// depends on: pass `std::future::pending()` for none). `on_stored` runs once
/// the approval is visible and before waiting: the caller records its
/// "pending" row there.
///
/// Every outcome removes the approval from the store. If the future is
/// dropped (the agent went away), the guard removes it in the background and
/// then runs `on_dropped`: the caller closes its "pending" row as cancelled
/// there.
pub async fn hold(
    store: &Arc<dyn ApprovalStore>,
    approval: &PendingApproval,
    on_dropped: Option<OnDropped>,
    withdrawn: impl std::future::Future<Output = ()>,
    on_stored: impl FnOnce(),
) -> HoldOutcome {
    let org_id = approval.organization_id.as_str();
    let workspace_id = approval.workspace_id.as_str();
    let id = approval.id.as_str();

    let decision_rx = store.prepare_wait(org_id, workspace_id, id).await;
    let mut guard = ApprovalGuard::new(
        id.to_string(),
        org_id.to_string(),
        workspace_id.to_string(),
        Arc::clone(store),
    );
    if let Some(run) = on_dropped {
        guard.on_dropped(run);
    }

    if let Err(error) = store.store(approval).await {
        warn!(approval_id = %id, error = ?error, "failed to store pending approval");
        guard.defuse();
        store.remove(org_id, workspace_id, id).await;
        return HoldOutcome::StoreUnavailable;
    }
    guard.mark_stored();
    crate::webhook::notify_pending(approval);
    on_stored();

    let mut shutdown_signal = shutdown::subscribe();
    let mut was_withdrawn = false;
    let waited = tokio::select! {
        outcome = decision_rx.wait(Duration::from_secs(APPROVAL_TIMEOUT_SECS)) => Some(outcome),
        // The card goes with it, so nobody approves a request that can no
        // longer run.
        () = withdrawn => {
            was_withdrawn = true;
            None
        }
        // Left alone, a request held across a shutdown would be cut without an
        // answer while its card lingered, approvable into a process that no
        // longer exists. Release it explicitly instead.
        () = shutdown_signal.wait() => None,
    };
    // Every arm below cleans up itself; the guard's Drop would race it.
    guard.defuse();
    store.remove(org_id, workspace_id, id).await;

    let result = match waited {
        None if was_withdrawn => HoldOutcome::Withdrawn,
        None => HoldOutcome::ShuttingDown,
        Some(Err(error)) => HoldOutcome::WaitFailed(error),
        Some(Ok(outcome)) => match outcome {
            Some(o) => match o.decision {
                ApprovalDecision::Approve | ApprovalDecision::ApproveCommand => {
                    HoldOutcome::Approved {
                        approved_by: o.approved_by,
                        command: o.decision == ApprovalDecision::ApproveCommand,
                    }
                }
                ApprovalDecision::Deny => HoldOutcome::Rejected {
                    rejection: Rejection::Declined,
                    decided_by: o.approved_by,
                },
            },
            None => HoldOutcome::Rejected {
                rejection: Rejection::Expired,
                decided_by: None,
            },
        },
    };
    let resolved = match &result {
        HoldOutcome::Approved { .. } => crate::webhook::ResolvedOutcome::Approved,
        HoldOutcome::Rejected {
            rejection: Rejection::Declined,
            ..
        } => crate::webhook::ResolvedOutcome::Denied,
        HoldOutcome::Rejected {
            rejection: Rejection::Expired,
            ..
        } => crate::webhook::ResolvedOutcome::Expired,
        HoldOutcome::Withdrawn => crate::webhook::ResolvedOutcome::Withdrawn,
        HoldOutcome::ShuttingDown => crate::webhook::ResolvedOutcome::ShuttingDown,
        HoldOutcome::WaitFailed(_) | HoldOutcome::StoreUnavailable => {
            crate::webhook::ResolvedOutcome::Cancelled
        }
    };
    crate::webhook::notify_resolved(id, workspace_id, resolved);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DecisionOutcome;

    fn pending(id: &str) -> PendingApproval {
        PendingApproval {
            id: id.to_string(),
            organization_id: "org".to_string(),
            workspace_id: "ws".to_string(),
            session_id: "session".to_string(),
            session_name: "Session".to_string(),
            method: "POST".to_string(),
            scheme: "https".to_string(),
            host: "api.example.com".to_string(),
            path: "/v1/things".to_string(),
            headers: std::collections::HashMap::new(),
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

    /// Decide `id` as soon as it is visible, the way a reviewer would.
    fn decide_when_stored(store: &Arc<dyn ApprovalStore>, id: &str, outcome: DecisionOutcome) {
        let store = Arc::clone(store);
        let id = id.to_string();
        tokio::spawn(async move {
            while store.get_pending("org", "ws", &id).await.is_none() {
                tokio::task::yield_now().await;
            }
            assert!(store.submit_outcome("org", "ws", &id, outcome).await);
        });
    }

    #[tokio::test]
    async fn an_approval_runs_once_and_leaves_nothing_pending() {
        // Of the request alone, or of the whole command it belongs to.
        for (decision, command) in [
            (ApprovalDecision::Approve, false),
            (ApprovalDecision::ApproveCommand, true),
        ] {
            let store = crate::in_memory();
            decide_when_stored(
                &store,
                "a1",
                DecisionOutcome {
                    decision,
                    approved_by: Some("u1".into()),
                },
            );
            let mut stored = false;
            let outcome = hold(&store, &pending("a1"), None, std::future::pending(), || {
                stored = true
            })
            .await;
            assert!(stored, "the pending row is recorded before waiting");
            assert_eq!(
                outcome,
                HoldOutcome::Approved {
                    approved_by: Some("u1".into()),
                    command,
                }
            );
            assert!(store.get_pending("org", "ws", "a1").await.is_none());
        }
    }

    #[tokio::test]
    async fn a_deny_is_a_decline() {
        let store = crate::in_memory();
        decide_when_stored(
            &store,
            "d1",
            DecisionOutcome {
                decision: ApprovalDecision::Deny,
                approved_by: Some("u2".into()),
            },
        );
        assert_eq!(
            hold(&store, &pending("d1"), None, std::future::pending(), || {}).await,
            HoldOutcome::Rejected {
                rejection: Rejection::Declined,
                decided_by: Some("u2".into())
            }
        );
    }

    #[test]
    fn rejections_keep_their_recorded_reasons() {
        assert_eq!(Rejection::Declined.telemetry_reason(), "denied");
        assert_eq!(Rejection::Expired.telemetry_reason(), "timed out");
    }

    /// A watch that ends the wait: nothing is left pending, and the outcome
    /// is not an approval.
    #[tokio::test]
    async fn a_withdrawn_hold_runs_nothing_and_leaves_nothing_pending() {
        let store = crate::in_memory();
        let outcome = hold(&store, &pending("w1"), None, std::future::ready(()), || {}).await;
        assert_eq!(outcome, HoldOutcome::Withdrawn);
        assert!(store.get_pending("org", "ws", "w1").await.is_none());
    }

    /// A close that says when it ran, and the end that hears it.
    fn close() -> (OnDropped, tokio::sync::mpsc::UnboundedReceiver<()>) {
        let (ran, hears) = tokio::sync::mpsc::unbounded_channel();
        let close: OnDropped = Box::new(move || {
            let _ = ran.send(());
        });
        (close, hears)
    }

    /// The agent went away while its request waited: nothing is left
    /// pending, and its lane closes the request's row, once.
    #[tokio::test]
    async fn a_dropped_hold_leaves_nothing_pending_and_closes_its_row() {
        let store = crate::in_memory();
        let (close, mut closed) = close();
        let approval = pending("g1");
        {
            let held = hold(
                &store,
                &approval,
                Some(close),
                std::future::pending(),
                || {},
            );
            tokio::pin!(held);
            tokio::select! {
                outcome = &mut held => panic!("nobody answered it: {outcome:?}"),
                () = async {
                    while store.get_pending("org", "ws", "g1").await.is_none() {
                        tokio::task::yield_now().await;
                    }
                } => {}
            }
        }
        let ran = tokio::time::timeout(Duration::from_secs(5), closed.recv()).await;
        assert_eq!(ran, Ok(Some(())), "the row is closed");
        assert!(store.get_pending("org", "ws", "g1").await.is_none());
        assert_eq!(closed.recv().await, None, "and closed once");
    }

    /// A hold that ends by itself tells its lane how, and the lane closes
    /// the row with that: the close of a dropped hold does not run.
    #[tokio::test]
    async fn a_hold_that_ends_does_not_close_its_row_as_dropped() {
        let store = crate::in_memory();
        let (close, mut closed) = close();
        let ended = hold(
            &store,
            &pending("w2"),
            Some(close),
            std::future::ready(()),
            || {},
        )
        .await;
        assert_eq!(ended, HoldOutcome::Withdrawn);
        assert_eq!(closed.recv().await, None);
    }
}

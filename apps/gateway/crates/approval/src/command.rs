//! A whole command a person approves.
//!
//! `onecli exec` says, with every call of a command, which run of it the
//! call belongs to and the command's line (`common::exec_run`). A card made
//! for such a call carries them ([`Command`]), and a person can approve the
//! command instead of the one call
//! ([`ApprovalDecision::ApproveCommand`](crate::ApprovalDecision)). That
//! stores a [`Pass`], and the calls of one run of that command, to that
//! service, then go without asking. It sends nothing the gateway kept: the
//! command run again sends its calls. The one call it does let out is a
//! call that waits on its connection, with the rest of that call's run.
//!
//! A pass is for one run: the first run that uses it takes it, and every
//! run has an id of its own. A pass given on a call that waits on its
//! connection is that call's run's from the start: the call goes out under
//! it. So once a command has ended, nothing an honest
//! agent runs goes under its pass: not another command, and not the same
//! one run again. The run and the line are the agent's own words, though,
//! and the gateway never sees the program. What bounds a pass whatever the
//! agent says is what the gateway does see: the session, the service, the
//! clock ([`PASS_SECS`]), and whether it was approved on a read
//! ([`Pass::writes`]).
//!
//! A call of a command that cannot be kept has a card with no call behind
//! it ([`crate::kept::Kept::command_only`]): there is nothing the gateway
//! could send, so its command is the one thing a person can approve.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::kept::{Claimed, Settled};
use crate::{unix_now, ApprovalDecision, DecisionOutcome, InMemoryApprovalStore};

/// How long a person's approval of a command lasts, from the approval: it
/// is dropped then if no run took it, and a run that is still going is
/// asked again for its next call. Taking it does not move it.
pub const PASS_SECS: u64 = crate::kept::KEEP_SECS;

/// The command a card's call belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Command {
    /// The command's line as the agent gave it: one line of text, shown as
    /// the agent's own words and never logged.
    pub text: String,
    /// What tells this command from another: a digest of its line exactly
    /// as it was sent (`common::exec_run::ExecRun::exact`). The shown line
    /// is cleaned, so two commands can show the same line.
    pub exact: String,
    /// The run of the command this call belongs to.
    pub run: String,
    /// The credential the call goes out with. A pass covers one service, so
    /// approving a command with one credential never lets it use another.
    pub service: String,
    /// Whether the call only reads. A command approved on such a call may
    /// only read ([`Pass::writes`]).
    pub reads: bool,
}

/// What a pass is found by.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PassKey {
    pub organization_id: String,
    pub workspace_id: String,
    pub session_id: String,
    /// One name for the service and the command's line together, that holds
    /// neither: a digest of the two.
    pub command: String,
}

/// A person's approval of a whole command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pass {
    /// The approval it was given on, which every call it lets through is
    /// logged as approved by.
    pub approval_id: String,
    /// When that approval's call was held, as its log row says it.
    pub triggered_at: String,
    pub approved_by: Option<String>,
    /// Whether it covers calls that are not reads. A command approved on a
    /// read may only read: the person saw nothing it would change.
    pub writes: bool,
}

impl Pass {
    /// Whether a call goes under this pass: any call, or only one that
    /// `reads`.
    #[must_use]
    pub fn covers(&self, reads: bool) -> bool {
        self.writes || reads
    }
}

/// Where passes are kept. A store that cannot answer has no pass: a call
/// then asks a person, as it would have.
#[async_trait]
pub trait CommandPasses: Send + Sync {
    /// Approve the command of a kept call, or of a card with no call behind
    /// it, that its caller holds (`claimed`): the call ends as `settled`,
    /// unsent, and `pass` is stored for [`PASS_SECS`] in place of any pass
    /// `key` had. No connection waits, so the pass is for the next run: no
    /// run has taken it, and the first to ask does.
    ///
    /// One step of the store. An agent that reads the call as ended finds
    /// the pass, and no pass is stored for a call that still waits.
    ///
    /// `Ok(false)`: the call is no longer this caller's (its claim ran
    /// out), and nothing was stored. `Err`: nothing was stored, and the
    /// call is still in its caller's hands.
    async fn approve_kept_command(
        &self,
        claimed: &Claimed,
        settled: &Settled,
        key: &PassKey,
        pass: &Pass,
    ) -> anyhow::Result<bool>;

    /// Approve the command of a call that waits on its connection: the call
    /// `pass` was given on ([`Pass::approval_id`]), in `key`'s vault. `run`
    /// holds that call open, so the pass is stored as `run`'s from the
    /// start and the call goes out, approved by [`Pass::approved_by`] with
    /// its command ([`ApprovalDecision::ApproveCommand`]).
    ///
    /// One step of the store. The call's run finds its pass from its next
    /// call on, and of two answers to one call only the first stores a
    /// pass: the second changes nothing.
    ///
    /// `Ok(false)`: the call no longer waits (it was answered, or its
    /// connection is gone), and nothing was stored. `Err`: nothing was
    /// stored, and the call waits on.
    async fn approve_held_command(
        &self,
        key: &PassKey,
        pass: &Pass,
        run: &str,
    ) -> anyhow::Result<bool>;

    /// The pass of `key`, for `run` to use: taken by `run` in this one step
    /// if no run had taken it. `None`: there is none, or another run took
    /// it.
    async fn command_pass(&self, key: &PassKey, run: &str) -> Option<Pass>;
}

/// A pass as the in-memory store holds it.
pub(crate) struct HeldPass {
    pass: Pass,
    /// The run that took it.
    run: Option<String>,
    expires_at: u64,
}

impl HeldPass {
    /// `pass` from now, taken by `run` or by nobody yet.
    pub(crate) fn new(pass: &Pass, run: Option<&str>) -> Self {
        Self {
            pass: pass.clone(),
            run: run.map(str::to_string),
            expires_at: unix_now() + PASS_SECS,
        }
    }

    pub(crate) fn expired(&self, now: u64) -> bool {
        self.expires_at <= now
    }
}

#[async_trait]
impl CommandPasses for InMemoryApprovalStore {
    async fn approve_kept_command(
        &self,
        claimed: &Claimed,
        settled: &Settled,
        key: &PassKey,
        pass: &Pass,
    ) -> anyhow::Result<bool> {
        Ok(self.settle_now(claimed, settled, None, Some((key, pass))))
    }

    async fn approve_held_command(
        &self,
        key: &PassKey,
        pass: &Pass,
        run: &str,
    ) -> anyhow::Result<bool> {
        // Whoever takes the call's wait answers it: a second answer finds
        // none, and stores nothing.
        let Some((_, decision)) = self.decisions.remove(&pass.approval_id) else {
            return Ok(false);
        };
        self.pending.remove(&pass.approval_id);
        // Its connection is gone.
        if decision.is_closed() {
            return Ok(false);
        }
        // Before the call wakes, so the rest of its run finds the pass.
        self.passes
            .insert(key.clone(), HeldPass::new(pass, Some(run)));
        let _ = decision.send(Some(DecisionOutcome {
            decision: ApprovalDecision::ApproveCommand,
            approved_by: pass.approved_by.clone(),
        }));
        Ok(true)
    }

    async fn command_pass(&self, key: &PassKey, run: &str) -> Option<Pass> {
        // The entry is held for the whole step: two runs never both take it.
        let mut held = self.passes.get_mut(key)?;
        if held.expired(unix_now()) {
            return None;
        }
        let taken_by = held.run.get_or_insert_with(|| run.to_string());
        (taken_by == run).then(|| held.pass.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kept::{waiting_card, KeptCalls as _, Outcome};
    use crate::ApprovalStore as _;

    fn key(session: &str) -> PassKey {
        PassKey {
            organization_id: "org".to_string(),
            workspace_id: "ws".to_string(),
            session_id: session.to_string(),
            command: "digest".to_string(),
        }
    }

    /// Keep the call `pass` is given on, for `key`'s session, and take it.
    async fn kept(store: &InMemoryApprovalStore, key: &PassKey, pass: &Pass) -> Claimed {
        let card = waiting_card(&pass.approval_id, &key.session_id, &pass.approval_id);
        store.keep(&card, "sealed").await.expect("keeps");
        store
            .claim(&card.organization_id, &card.workspace_id, &card.id)
            .await
            .expect("claimed")
    }

    /// A person approves the command of the kept call in `claimed`.
    async fn approve_claimed(
        store: &InMemoryApprovalStore,
        claimed: &Claimed,
        key: &PassKey,
        pass: &Pass,
    ) -> bool {
        let settled =
            Settled::of(&claimed.card, Outcome::CommandApproved, unix_now()).expect("a kept card");
        store
            .approve_kept_command(claimed, &settled, key, pass)
            .await
            .expect("answers")
    }

    /// A person approves the command of a kept call: what a pass for the
    /// next run comes from.
    async fn approve_kept(store: &InMemoryApprovalStore, key: &PassKey, pass: &Pass) {
        let claimed = kept(store, key, pass).await;
        assert!(approve_claimed(store, &claimed, key, pass).await);
    }

    fn pass(approval_id: &str, writes: bool) -> Pass {
        Pass {
            approval_id: approval_id.to_string(),
            triggered_at: "2026-01-01T00:00:00Z".to_string(),
            approved_by: Some("user_1".to_string()),
            writes,
        }
    }

    #[tokio::test]
    async fn the_first_run_takes_a_pass_and_no_other_run_gets_it() {
        let store = InMemoryApprovalStore::new();
        assert_eq!(store.command_pass(&key("s1"), "run-a").await, None);
        approve_kept(&store, &key("s1"), &pass("a1", true)).await;

        assert_eq!(
            store.command_pass(&key("s1"), "run-a").await,
            Some(pass("a1", true))
        );
        // The same run again, as often as it calls.
        assert_eq!(
            store.command_pass(&key("s1"), "run-a").await,
            Some(pass("a1", true))
        );
        // The command run again is another run.
        assert_eq!(store.command_pass(&key("s1"), "run-b").await, None);
        // Another session never had one.
        assert_eq!(store.command_pass(&key("s2"), "run-a").await, None);
    }

    #[tokio::test]
    async fn a_new_approval_is_a_new_pass_for_a_new_run() {
        let store = InMemoryApprovalStore::new();
        approve_kept(&store, &key("s1"), &pass("a1", false)).await;
        assert!(store.command_pass(&key("s1"), "run-a").await.is_some());

        approve_kept(&store, &key("s1"), &pass("a2", true)).await;
        assert_eq!(
            store.command_pass(&key("s1"), "run-b").await,
            Some(pass("a2", true))
        );
        assert_eq!(store.command_pass(&key("s1"), "run-a").await, None);
    }

    #[tokio::test]
    async fn a_pass_runs_out_whether_or_not_a_run_took_it() {
        let store = InMemoryApprovalStore::new();
        approve_kept(&store, &key("s1"), &pass("a1", true)).await;
        assert!(store.command_pass(&key("s1"), "run-a").await.is_some());
        store.passes.get_mut(&key("s1")).unwrap().expires_at = unix_now();
        assert_eq!(store.command_pass(&key("s1"), "run-a").await, None);

        approve_kept(&store, &key("s2"), &pass("a2", true)).await;
        store.passes.get_mut(&key("s2")).unwrap().expires_at = unix_now();
        assert_eq!(store.command_pass(&key("s2"), "run-a").await, None);
    }

    /// The call's end and its command's pass are one step: an agent that
    /// reads the call as ended finds the pass.
    #[tokio::test]
    async fn approving_a_kept_call_s_command_ends_the_call_and_stores_the_pass() {
        let store = InMemoryApprovalStore::new();
        approve_kept(&store, &key("s1"), &pass("a1", true)).await;

        let ended = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("settled");
        assert_eq!(ended.outcome, Outcome::CommandApproved);
        assert!(store
            .get_kept("org", "ws", "a1")
            .await
            .expect("the store answers")
            .is_none());
        assert_eq!(
            store.command_pass(&key("s1"), "run-a").await,
            Some(pass("a1", true))
        );
    }

    /// A call that is no longer its caller's is not ended, and its command
    /// gets no pass: the call waits on, for an answer of its own.
    #[tokio::test]
    async fn a_kept_call_that_is_no_longer_its_caller_s_gets_no_pass() {
        let store = InMemoryApprovalStore::new();
        let claimed = kept(&store, &key("s1"), &pass("a1", true)).await;
        store.release(&claimed).await.expect("gives it back");

        assert!(!approve_claimed(&store, &claimed, &key("s1"), &pass("a1", true)).await);
        assert_eq!(store.command_pass(&key("s1"), "run-a").await, None);
        assert!(store
            .get_kept("org", "ws", "a1")
            .await
            .expect("the store answers")
            .is_some());
        assert!(store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .is_none());
    }

    /// The wait of a call that waits on its connection.
    async fn held(store: &InMemoryApprovalStore, id: &str) -> crate::DecisionReceiver {
        store.prepare_wait("org", "ws", id).await
    }

    #[tokio::test]
    async fn approving_a_held_call_s_command_gives_its_run_the_pass_and_sends_the_call() {
        let store = InMemoryApprovalStore::new();
        let wait = held(&store, "a1").await;

        assert!(store
            .approve_held_command(&key("s1"), &pass("a1", true), "run-a")
            .await
            .unwrap());
        // The pass was there before the call woke.
        assert_eq!(
            store.command_pass(&key("s1"), "run-a").await,
            Some(pass("a1", true))
        );
        let outcome = wait
            .wait(std::time::Duration::from_secs(5))
            .await
            .expect("a wait that works")
            .expect("a decision");
        assert_eq!(outcome.decision, ApprovalDecision::ApproveCommand);
        assert_eq!(outcome.approved_by.as_deref(), Some("user_1"));
        // Another run that asks does not take it.
        assert_eq!(store.command_pass(&key("s1"), "run-b").await, None);
    }

    /// Two pages read one card and both approve its command. The second
    /// answer must not replace the first one's pass, nor take it away.
    #[tokio::test]
    async fn a_second_answer_to_a_held_call_changes_nothing() {
        let store = InMemoryApprovalStore::new();
        let _wait = held(&store, "a1").await;
        let (first, second) = (
            pass("a1", true),
            Pass {
                approved_by: Some("user_2".to_string()),
                ..pass("a1", true)
            },
        );

        assert!(store
            .approve_held_command(&key("s1"), &first, "run-a")
            .await
            .unwrap());
        assert!(!store
            .approve_held_command(&key("s1"), &second, "run-a")
            .await
            .unwrap());
        assert_eq!(store.command_pass(&key("s1"), "run-a").await, Some(first));
    }

    #[tokio::test]
    async fn a_held_call_that_no_longer_waits_gets_no_pass() {
        let store = InMemoryApprovalStore::new();
        // Never held, or answered and removed.
        assert!(!store
            .approve_held_command(&key("s1"), &pass("a1", true), "run-a")
            .await
            .unwrap());
        // Its connection went, and the store has not been told yet.
        drop(held(&store, "a2").await);
        assert!(!store
            .approve_held_command(&key("s1"), &pass("a2", true), "run-a")
            .await
            .unwrap());
        assert_eq!(store.command_pass(&key("s1"), "run-a").await, None);
    }

    #[test]
    fn a_pass_given_on_a_read_covers_reads_only() {
        let reads = pass("a1", false);
        assert!(reads.covers(true) && !reads.covers(false));
        let all = pass("a1", true);
        assert!(all.covers(true) && all.covers(false));
    }
}

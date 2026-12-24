//! Kept calls: a call that needs a person's approval, stored whole so the
//! gateway sends it itself when they approve.
//!
//! A held call ([`crate::hold`]) lives on its agent's open connection and
//! dies with it. A kept call has no connection: the agent was answered at
//! once with the approval's id, and the call waits in the store. So every
//! step of its life is a step in the store, taken by whichever gateway
//! instance gets there, and each one must happen once:
//!
//! 1. [`KeptCalls::keep`] stores the card with its sealed call, unless the
//!    same session already has the same call waiting;
//! 2. [`KeptCalls::claim`] gives one caller the right to settle it: the
//!    instance a decision reaches, the agent's own cancel, or the sweep that
//!    finds it out of time. What it gets ([`Claimed`]) is its own: nobody
//!    else writes the call with it;
//! 3. [`KeptCalls::settle`] records how it ended, for the agent to collect.
//!
//! What a kept call is (its bytes, how it is sealed, how it is sent) is the
//! proxy's business. This module holds only what a store needs to know.
//!
//! A kept call and its answer are whole bodies in a store every
//! organization shares, so each organization has only so much room in it
//! ([`ORG_BYTES_MAX`]), and so have all of them together
//! ([`STORE_BYTES_MAX`]). A call takes its room in the step that keeps it,
//! and an answer before it is stored ([`KeptCalls::take_room`]).

use std::collections::HashMap;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::command::{HeldPass, Pass, PassKey};
use crate::{
    unix_now, InMemoryApprovalStore, InMemoryNewApprovalWait, NewApprovalReceiver, PendingApproval,
    BROADCAST_CAPACITY,
};

/// How long a kept call can be approved (seconds).
pub const KEEP_SECS: u64 = 15 * 60;

/// How long a settled call's outcome can be collected, and how long one
/// that is read again ([`Settled::read_again`]) is (seconds).
pub const SETTLED_SECS: u64 = 15 * 60;

/// How long one claim lasts (seconds). Whoever claims a call settles or
/// releases it well inside this. A claim that outlives it was dropped by an
/// instance that died or was held up, and the call is claimed again by the
/// sweep: whatever its first holder writes after that is refused
/// ([`Claimed`]).
pub const CLAIM_SECS: u64 = 5 * 60;

/// The most kept calls of one agent session that wait at once.
pub const SESSION_MAX: usize = 50;

/// The most kept calls of one vault that wait at once, whatever sessions
/// they come from: sessions are cheap to start, and a person answers every
/// one of these.
pub const VAULT_MAX: usize = 200;

/// The room one organization has in the store for its kept calls and their
/// answers: the most bytes it may put there within [`ROOM_WINDOWS`] windows
/// of [`ROOM_WINDOW_SECS`], which is about an hour.
///
/// A kept call holds up to a megabyte, and so does its answer, in the store
/// every organization shares. The caps above count calls that wait, in one
/// vault: an organization has as many vaults as it likes, and answers are
/// stored as fast as calls are approved. So what an organization puts in is
/// counted in bytes, as it is put in. Nothing kept lives as long as the
/// windows reach back (a call [`KEEP_SECS`] and the time to send and settle
/// it, an answer [`SETTLED_SECS`]), so this is also the most one
/// organization holds there at any moment.
pub const ORG_BYTES_MAX: u64 = 128 * 1024 * 1024;

/// The room all organizations have together, in a store that names no
/// memory limit of its own: the single-instance store, which is this
/// process's memory, and a shared store with no limit set. A shared store
/// with a limit gives a share of that limit instead.
///
/// Each organization's room is its own, and there are as many
/// organizations as people make. So what they put in together is counted
/// too, in the same windows. A store with none of this room left answers
/// every organization as one with no room of its own is answered: a new
/// call is held on its connection, and an answer is kept by its status
/// alone. Nothing already kept is lost to make room.
pub const STORE_BYTES_MAX: u64 = 4 * ORG_BYTES_MAX;

/// The length of one window an organization's room is counted in (seconds).
pub const ROOM_WINDOW_SECS: u64 = 15 * 60;

/// How many windows count, the current one included. Together they reach
/// back at least `(ROOM_WINDOWS - 1) * ROOM_WINDOW_SECS`: longer than
/// anything kept lives.
pub const ROOM_WINDOWS: u64 = 4;

/// The window `now` falls in.
#[must_use]
pub const fn room_window(now: u64) -> u64 {
    now / ROOM_WINDOW_SECS
}

/// What a kept call takes of its organization's room beyond its sealed
/// bytes and its card: the store's own keys and list entries for it. They
/// are made of ids and a fingerprint, so they are bounded, and this is more
/// than they come to.
pub const CALL_ROOM_OVERHEAD: u64 = 2 * 1024;

/// The room a kept call takes: its sealed `call`, its `card` exactly as it
/// is stored (the card's JSON), and [`CALL_ROOM_OVERHEAD`].
///
/// The card is counted by its real length. It carries up to 8 KiB of the
/// body as text, which JSON writes at up to six bytes for one, so it can be
/// several times that. The record of how the call ended takes the card's
/// place and is smaller: [`Settled`] holds a few of the card's fields.
#[must_use]
pub const fn call_room(call: &str, card: &str) -> u64 {
    (call.len() as u64)
        .saturating_add(card.len() as u64)
        .saturating_add(CALL_ROOM_OVERHEAD)
}

/// Where a kept call stands while its card is listed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum KeptState {
    /// A person can approve or deny it.
    Waiting,
    /// A person approved it and the gateway is sending it. `approved_by` is
    /// who, when the decision carried it.
    Sending { approved_by: Option<String> },
}

impl KeptState {
    /// The word the card's row carries.
    #[must_use]
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::Sending { .. } => "sending",
        }
    }
}

/// What a kept call's card carries beyond a held call's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Kept {
    /// What makes two calls of one session the same call.
    pub fingerprint: String,
    #[serde(flatten)]
    pub state: KeptState,
    /// The request log row of this call, which each step updates.
    pub log_id: String,
    /// When the call was held, as its log row says it.
    pub triggered_at: String,
    /// The last approval could not reach the service. Nothing was sent, and
    /// approving again tries again.
    #[serde(default)]
    pub unreachable: bool,
    /// The call itself is not stored: it could not be kept, and it belongs
    /// to a command ([`crate::command`]). Nothing can send it. A person
    /// approves its command or denies it, and its agent runs the command
    /// again.
    #[serde(default)]
    pub command_only: bool,
}

/// How a kept call ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// It was approved and there is an answer: the service's, or the
    /// gateway's own refusal at send time.
    Answered,
    /// A person denied it. Nothing was sent.
    Denied,
    /// Nobody answered in time. Nothing was sent.
    Expired,
    /// Its agent cancelled it. Nothing was sent.
    Cancelled,
    /// It was approved and sent, and no answer came back. It may have run.
    Unknown,
    /// A person approved the whole command it belongs to
    /// ([`crate::command`]). Nothing was sent: the command sends it when it
    /// is run again.
    CommandApproved,
}

impl Outcome {
    /// The word an agent reads.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Answered => "answered",
            Self::Denied => "denied",
            Self::Expired => "expired",
            Self::Cancelled => "cancelled",
            Self::Unknown => "unknown",
            Self::CommandApproved => "command_approved",
        }
    }

    /// Whether the same call sent again gets this outcome, until the agent
    /// has collected it. A call that was sent is never sent again unasked,
    /// and an agent that only sends its call again must still be told that
    /// its person said no, or that nobody answered. A call its agent
    /// cancelled is simply a new call: the agent knows. So is one whose
    /// command was approved: sending it again is the run that approval is
    /// for.
    #[must_use]
    pub fn is_replayed(self) -> bool {
        !matches!(self, Self::Cancelled | Self::CommandApproved)
    }
}

/// Whether a call with this method only reads: `GET` or `HEAD`. Sending a
/// read's answer to the same call again changes nothing anywhere, so an
/// answered read can be read again ([`Settled::read_again`]). Any other
/// method may change something each time it is sent, and two of those
/// that look the same may be two things its agent wants done.
#[must_use]
pub fn is_read(method: &str) -> bool {
    matches!(method, "GET" | "HEAD")
}

/// A kept call that ended, kept [`SETTLED_SECS`] for its agent to collect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settled {
    pub id: String,
    pub organization_id: String,
    pub workspace_id: String,
    pub session_id: String,
    pub fingerprint: String,
    pub method: String,
    pub host: String,
    pub path: String,
    pub created_at: u64,
    pub outcome: Outcome,
    /// After this the record is gone.
    pub expires_at: u64,
    /// The same call sent again gets this outcome every time, for as long
    /// as the record is there, and reading it collects nothing: the answer
    /// a service gave a read ([`is_read`]). A tool that makes one call
    /// after another, each needing approval, is run again after each
    /// approval, and gets past the calls already answered this way.
    ///
    /// `false` is every other outcome, which is told once: reading it
    /// collects it. An agent that wants the read sent anew drops the answer
    /// first, which collects it too.
    #[serde(default)]
    pub read_again: bool,
    /// The same call sent again is a new call: its agent has read an
    /// outcome that is told once, or dropped one that is read again.
    #[serde(default)]
    pub collected: bool,
}

impl Settled {
    /// The record of `approval` ending in `outcome` at `now`. `None` for a
    /// card that is not a kept call's.
    #[must_use]
    pub fn of(approval: &PendingApproval, outcome: Outcome, now: u64) -> Option<Self> {
        let kept = approval.kept.as_ref()?;
        Some(Self {
            id: approval.id.clone(),
            organization_id: approval.organization_id.clone(),
            workspace_id: approval.workspace_id.clone(),
            session_id: approval.session_id.clone(),
            fingerprint: kept.fingerprint.clone(),
            method: approval.method.clone(),
            host: approval.host.clone(),
            path: approval.path.clone(),
            created_at: approval.created_at,
            outcome,
            expires_at: now + SETTLED_SECS,
            read_again: false,
            collected: false,
        })
    }
}

/// A kept call in one caller's hands: its card, and the claim that makes
/// this caller the one who writes it. Whoever holds it changes its card
/// here and writes it with [`KeptCalls::put_claimed`], gives the call back
/// with [`KeptCalls::release`], or ends it with [`KeptCalls::settle`].
///
/// The claim is this holder's alone, and a store knows one claim from the
/// next. A holder whose claim ran out writes nothing, whether or not
/// somebody else has the call by then: one that was held up past
/// [`CLAIM_SECS`] cannot undo what was done with the call meanwhile, or
/// take it out of the hands it is in now.
#[derive(Debug, Clone, PartialEq)]
pub struct Claimed {
    pub card: PendingApproval,
    claim: String,
}

impl Claimed {
    /// For a store: `card` as it stood when the claim it names `claim` was
    /// taken.
    #[must_use]
    pub fn new(card: PendingApproval, claim: String) -> Self {
        Self { card, claim }
    }

    /// What names this claim in its store.
    #[must_use]
    pub fn claim(&self) -> &str {
        &self.claim
    }
}

/// What [`KeptCalls::keep`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Keep {
    /// The call is stored and its card is visible.
    Stored,
    /// The session already has this call: the id of that one. Nothing new
    /// was stored.
    Same(String),
    /// The session has [`SESSION_MAX`] calls waiting, or its vault has
    /// [`VAULT_MAX`]. Nothing was stored.
    Full,
    /// Its organization has no room left for it ([`ORG_BYTES_MAX`]), or
    /// the store has none ([`STORE_BYTES_MAX`]). Nothing was stored.
    NoRoom,
}

/// A kept call that needs looking at: out of time, or left mid-send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Due {
    pub organization_id: String,
    pub workspace_id: String,
    pub id: String,
}

/// The store's side of kept calls. Every method names the organization and
/// the workspace, and reads nothing outside them: an id of another
/// workspace is an id that is not there.
#[async_trait]
pub trait KeptCalls: Send + Sync {
    /// Store `approval` (a card that carries [`Kept`]) with its sealed
    /// `call`, in one step that also decides whether the session already has
    /// this call, whether it has room for one more, and whether its
    /// organization and the store have room for it. A call that is stored
    /// takes [`call_room`] of both rooms. One that is not takes none.
    async fn keep(&self, approval: &PendingApproval, call: &str) -> anyhow::Result<Keep>;

    /// The id of the call of `session_id` with this fingerprint that waits,
    /// is being sent, or ended with an outcome not yet collected.
    async fn same_call(
        &self,
        org_id: &str,
        workspace_id: &str,
        session_id: &str,
        fingerprint: &str,
    ) -> Option<String>;

    /// Whether `session_id` may have a call that
    /// [`same_call`](Self::same_call) would find. `true` says to look, and
    /// may outlast the session's last such call. `false` says the store
    /// found none, or could not be asked.
    ///
    /// A store that cannot answer says `false` on purpose. This is asked
    /// for every call the gateway is about to send on (so it is one cheap
    /// read), and a store that is down must not stop calls that need no
    /// approval.
    ///
    /// The cost: while the store cannot answer, a call whose rule now
    /// allows it is sent even if the same call is still kept from before
    /// the rule changed. If a person then approves that kept call, it is
    /// sent too.
    async fn may_have_calls(&self, org_id: &str, workspace_id: &str, session_id: &str) -> bool;

    /// Take `bytes` of the organization's room in the store
    /// ([`ORG_BYTES_MAX`]) and of the store's own ([`STORE_BYTES_MAX`]),
    /// for an answer about to be stored. A call takes its own when it is
    /// kept ([`keep`](Self::keep)). `false`: one of the two has that much
    /// no longer, and nothing was taken of either. What is taken is not
    /// given back: it runs out with its window. A store that cannot answer
    /// says `false`.
    async fn take_room(&self, org_id: &str, bytes: u64) -> bool;

    /// A kept call's card, whatever its clock says. [`get_pending`] hides a
    /// card that ran out of time, and that card still has to be settled.
    ///
    /// `Err`: the store could not be asked. That is not a store that has
    /// no such card (`None`): an agent told its call is not there sends it
    /// again, and one told to ask again does not.
    ///
    /// [`get_pending`]: crate::ApprovalStore::get_pending
    async fn get_kept(
        &self,
        org_id: &str,
        workspace_id: &str,
        id: &str,
    ) -> anyhow::Result<Option<PendingApproval>>;

    /// The sealed call of a kept card.
    async fn kept_call(&self, org_id: &str, workspace_id: &str, id: &str) -> Option<String>;

    /// Take the right to settle a kept call, for [`CLAIM_SECS`]. One caller
    /// gets it, with the card as it stands: everyone else gets `None`, as
    /// they do for an id that is not a kept call here.
    async fn claim(&self, org_id: &str, workspace_id: &str, id: &str) -> Option<Claimed>;

    /// Write the card of a call this caller holds again, keeping the claim:
    /// its holder says it is sending. Whoever waits on
    /// [`subscribe_steps`](Self::subscribe_steps) wakes.
    ///
    /// `Err`: the claim is no longer this caller's, or the store failed.
    /// Nothing was written.
    async fn put_claimed(&self, claimed: &Claimed) -> anyhow::Result<()>;

    /// Write the card of a call this caller holds again and give the claim
    /// up: the call waits for a person once more. Whoever waits on
    /// [`subscribe_steps`](Self::subscribe_steps) wakes.
    ///
    /// `Err`: the claim is no longer this caller's, or the store failed.
    /// Nothing was written, and whoever holds the call now still does.
    async fn release(&self, claimed: &Claimed) -> anyhow::Result<()>;

    /// Record how a call this caller holds ended, with its sealed `answer`
    /// when it has one. The card, the call and the claim go, and whoever
    /// waits on [`subscribe_steps`](Self::subscribe_steps) wakes.
    ///
    /// `false`: the claim is no longer this caller's (it ran out, and the
    /// call may be settled or in other hands by now), and nothing was
    /// written.
    async fn settle(
        &self,
        claimed: &Claimed,
        settled: &Settled,
        answer: Option<&str>,
    ) -> anyhow::Result<bool>;

    /// How a kept call ended, while that is kept. `Err` as
    /// [`get_kept`](Self::get_kept)'s.
    async fn settled(
        &self,
        org_id: &str,
        workspace_id: &str,
        id: &str,
    ) -> anyhow::Result<Option<Settled>>;

    /// The sealed answer of a settled call. `Err` as
    /// [`get_kept`](Self::get_kept)'s: an answer that could not be asked
    /// for is not one that was never kept.
    async fn answer(
        &self,
        org_id: &str,
        workspace_id: &str,
        id: &str,
    ) -> anyhow::Result<Option<String>>;

    /// Mark a settled call as collected: the same call sent again is a new
    /// call from here on. The record stays, to be read by its id.
    ///
    /// `false`: the store could not write it, and the same call sent again
    /// still reads this outcome.
    async fn collect(&self, settled: &Settled) -> bool;

    /// Subscribe to this call's next step: it is being sent, it waits
    /// again, or it settled. **Open it before the read it guards**, as with
    /// [`subscribe_new`](crate::ApprovalStore::subscribe_new), and wait only
    /// on a call that read finds: an id that is not a call here gets a
    /// receiver as well, which may wake at once or not at all.
    async fn subscribe_steps(
        &self,
        org_id: &str,
        workspace_id: &str,
        id: &str,
    ) -> NewApprovalReceiver;

    /// Up to `limit` kept calls that need looking at as of `now`: waiting
    /// past their time, or still marked as sending after their claim ran
    /// out. A call named here is not named again for a while, so two
    /// instances do not work through the same ones.
    async fn due(&self, now: u64, limit: usize) -> Vec<Due>;
}

// ── In-memory implementation ───────────────────────────────────────────

/// A settled call with its sealed answer.
struct SettledEntry {
    settled: Settled,
    answer: Option<String>,
}

/// What was put into one room during the windows that still count, oldest
/// first.
#[derive(Default)]
struct Taken(Vec<(u64, u64)>);

impl Taken {
    /// Forget the windows that no longer count at `window`.
    fn forget_before(&mut self, window: u64) {
        self.0.retain(|(of, _)| of + ROOM_WINDOWS > window);
    }

    fn bytes(&self) -> u64 {
        self.0.iter().map(|(_, bytes)| bytes).sum()
    }

    fn add(&mut self, window: u64, bytes: u64) {
        match self.0.last_mut() {
            Some((of, so_far)) if *of == window => *so_far += bytes,
            _ => self.0.push((window, bytes)),
        }
    }
}

/// One claim on a kept call.
struct Claim {
    /// What [`Claimed::claim`] names it by.
    name: String,
    /// When it runs out (unix seconds).
    until: u64,
}

/// Everything the in-memory store keeps about kept calls beyond their
/// cards. One lock, never held across an await: each method below is one
/// step that either happens whole or not at all.
#[derive(Default)]
pub(crate) struct InMemoryKept {
    /// Sealed calls: approval id → call.
    calls: HashMap<String, String>,
    /// Claims: approval id → the claim on it.
    claims: HashMap<String, Claim>,
    /// How many claims were taken: the next one's name.
    claims_taken: u64,
    /// The calls a session has: (workspace, session) → fingerprint →
    /// approval id. A session with none has no entry.
    same: HashMap<(String, String), HashMap<String, String>>,
    /// Settled calls: approval id → record and answer.
    settled: HashMap<String, SettledEntry>,
    /// Settle wake-ups: approval id → sender.
    wakes: HashMap<String, broadcast::Sender<()>>,
    /// The room each organization took.
    room: HashMap<String, Taken>,
    /// The room all of them took together.
    store_room: Taken,
}

impl InMemoryKept {
    /// Take `bytes` of the organization's room and of the store's at `now`,
    /// when both have them.
    fn take_room(&mut self, org_id: &str, bytes: u64, now: u64) -> bool {
        let window = room_window(now);
        let of_org = self.room.entry(org_id.to_string()).or_default();
        of_org.forget_before(window);
        self.store_room.forget_before(window);
        if of_org.bytes().saturating_add(bytes) > ORG_BYTES_MAX
            || self.store_room.bytes().saturating_add(bytes) > STORE_BYTES_MAX
        {
            return false;
        }
        of_org.add(window, bytes);
        self.store_room.add(window, bytes);
        true
    }

    /// Drop settled records that ran out, with what points at them, and the
    /// room windows that no longer count.
    pub(crate) fn drop_expired(&mut self, now: u64) {
        let window = room_window(now);
        self.room.retain(|_, taken| {
            taken.forget_before(window);
            !taken.0.is_empty()
        });
        self.store_room.forget_before(window);
        let gone: Vec<String> = self
            .settled
            .iter()
            .filter(|(_, entry)| entry.settled.expires_at <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for id in gone {
            self.wakes.remove(&id);
            let Some(SettledEntry { settled, .. }) = self.settled.remove(&id) else {
                continue;
            };
            let key = same_key(
                &settled.workspace_id,
                &settled.session_id,
                &settled.fingerprint,
            );
            // Only its own: a newer call with the same fingerprint keeps its entry.
            if self.same_id(&key) == Some(&id) {
                self.drop_same(&key);
            }
        }
    }

    /// The id a session's same call goes by.
    fn same_id(&self, key: &SameKey) -> Option<&String> {
        self.same.get(&key.session)?.get(&key.fingerprint)
    }

    /// Forget a session's same call, and the session with its last one.
    fn drop_same(&mut self, key: &SameKey) {
        if let Some(calls) = self.same.get_mut(&key.session) {
            calls.remove(&key.fingerprint);
            if calls.is_empty() {
                self.same.remove(&key.session);
            }
        }
    }

    fn claimed(&self, id: &str, now: u64) -> bool {
        self.claims.get(id).is_some_and(|claim| claim.until > now)
    }

    /// Whether `claimed` is still its caller's: the claim on its call is
    /// the one it names, and has not run out.
    fn holds(&self, claimed: &Claimed, now: u64) -> bool {
        self.claims
            .get(&claimed.card.id)
            .is_some_and(|claim| claim.until > now && claim.name == claimed.claim)
    }

    /// Wake whoever waits on this call's next step.
    fn wake(&self, id: &str) {
        if let Some(wake) = self.wakes.get(id) {
            let _ = wake.send(()); // ok if nobody waits
        }
    }

    /// Whether a settled record of `id` is still kept.
    fn has_settled(&self, id: &str, now: u64) -> bool {
        self.settled
            .get(id)
            .is_some_and(|entry| entry.settled.expires_at > now)
    }
}

/// Where a session's same call is found.
struct SameKey {
    /// (workspace, session).
    session: (String, String),
    fingerprint: String,
}

fn same_key(workspace_id: &str, session_id: &str, fingerprint: &str) -> SameKey {
    SameKey {
        session: (workspace_id.to_string(), session_id.to_string()),
        fingerprint: fingerprint.to_string(),
    }
}

/// Why a store wrote nothing for a caller whose claim is no longer its own.
pub const NOT_ITS_HOLDER: &str = "the kept call is no longer this caller's to write";

impl InMemoryApprovalStore {
    /// Write a kept call's card again where it still is. Where it is gone
    /// the call was settled: writing the card back would bring a settled
    /// call to life.
    fn rewrite(&self, approval: &PendingApproval) -> anyhow::Result<()> {
        let Some(mut card) = self.pending.get_mut(&approval.id) else {
            anyhow::bail!("the kept call is no longer there");
        };
        *card = approval.clone();
        Ok(())
    }

    /// The card of a kept call in this workspace, whatever its clock says.
    fn kept_card(&self, org_id: &str, workspace_id: &str, id: &str) -> Option<PendingApproval> {
        self.pending
            .get(id)
            .filter(|a| {
                a.kept.is_some() && a.organization_id == org_id && a.workspace_id == workspace_id
            })
            .map(|a| a.value().clone())
    }

    fn kept(&self) -> std::sync::MutexGuard<'_, InMemoryKept> {
        // A poisoned lock means a panic mid-step. The maps are still whole
        // (each step is a handful of inserts), so go on with them.
        self.kept
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The id the session's same call goes by, while that call is still
    /// there: its card, or its settled record. An entry that points at
    /// neither is dropped.
    fn live_same(&self, state: &mut InMemoryKept, key: &SameKey, now: u64) -> Option<String> {
        let id = state.same_id(key)?.clone();
        if self.pending.contains_key(&id) || state.has_settled(&id, now) {
            return Some(id);
        }
        state.drop_same(key);
        None
    }

    /// End the call in `claimed`'s hands as `settled`. With `pass`, the
    /// call ends because a person approved its command, and the pass is
    /// stored for that command's next run
    /// ([`CommandPasses::approve_kept_command`](crate::command::CommandPasses)).
    ///
    /// One step, under the kept calls' lock: nobody reads the call as ended
    /// before its pass is there. `false`: the call is no longer this
    /// caller's, and nothing was written.
    pub(crate) fn settle_now(
        &self,
        claimed: &Claimed,
        settled: &Settled,
        answer: Option<&str>,
        pass: Option<(&PassKey, &Pass)>,
    ) -> bool {
        let mut state = self.kept();
        if !state.holds(claimed, unix_now()) || self.pending.remove(&settled.id).is_none() {
            return false;
        }
        if let Some((key, pass)) = pass {
            self.passes.insert(key.clone(), HeldPass::new(pass, None));
        }
        state.calls.remove(&settled.id);
        state.claims.remove(&settled.id);
        if !settled.outcome.is_replayed() {
            state.drop_same(&same_key(
                &settled.workspace_id,
                &settled.session_id,
                &settled.fingerprint,
            ));
        }
        state.settled.insert(
            settled.id.clone(),
            SettledEntry {
                settled: settled.clone(),
                answer: answer.map(str::to_string),
            },
        );
        state.wake(&settled.id);
        true
    }
}

#[async_trait]
impl KeptCalls for InMemoryApprovalStore {
    async fn keep(&self, approval: &PendingApproval, call: &str) -> anyhow::Result<Keep> {
        let Some(kept) = approval.kept.as_ref() else {
            anyhow::bail!("only a kept call's card is kept");
        };
        let now = unix_now();
        let key = same_key(
            &approval.workspace_id,
            &approval.session_id,
            &kept.fingerprint,
        );
        // The card as the shared store holds it, so both count alike.
        let room = call_room(call, &serde_json::to_string(approval)?);
        {
            let mut state = self.kept();
            if let Some(id) = self.live_same(&mut state, &key, now) {
                return Ok(Keep::Same(id));
            }
            let (mut of_session, mut of_vault) = (0, 0);
            for waiting in self.pending.iter().filter(|a| {
                a.kept.is_some() && a.workspace_id == approval.workspace_id && a.expires_at > now
            }) {
                of_vault += 1;
                if waiting.session_id == approval.session_id {
                    of_session += 1;
                }
            }
            if of_session >= SESSION_MAX || of_vault >= VAULT_MAX {
                return Ok(Keep::Full);
            }
            if !state.take_room(&approval.organization_id, room, now) {
                return Ok(Keep::NoRoom);
            }
            state
                .same
                .entry(key.session)
                .or_default()
                .insert(key.fingerprint, approval.id.clone());
            state.calls.insert(approval.id.clone(), call.to_string());
            self.pending.insert(approval.id.clone(), approval.clone());
        }
        self.notify_new(approval);
        Ok(Keep::Stored)
    }

    async fn same_call(
        &self,
        _org_id: &str,
        workspace_id: &str,
        session_id: &str,
        fingerprint: &str,
    ) -> Option<String> {
        let mut state = self.kept();
        self.live_same(
            &mut state,
            &same_key(workspace_id, session_id, fingerprint),
            unix_now(),
        )
    }

    async fn may_have_calls(&self, _org_id: &str, workspace_id: &str, session_id: &str) -> bool {
        self.kept()
            .same
            .contains_key(&(workspace_id.to_string(), session_id.to_string()))
    }

    async fn take_room(&self, org_id: &str, bytes: u64) -> bool {
        self.kept().take_room(org_id, bytes, unix_now())
    }

    async fn get_kept(
        &self,
        org_id: &str,
        workspace_id: &str,
        id: &str,
    ) -> anyhow::Result<Option<PendingApproval>> {
        Ok(self.kept_card(org_id, workspace_id, id))
    }

    async fn kept_call(&self, org_id: &str, workspace_id: &str, id: &str) -> Option<String> {
        self.kept_card(org_id, workspace_id, id)?;
        self.kept().calls.get(id).cloned()
    }

    async fn claim(&self, org_id: &str, workspace_id: &str, id: &str) -> Option<Claimed> {
        let now = unix_now();
        let mut state = self.kept();
        if state.claimed(id, now) {
            return None;
        }
        let card = self.kept_card(org_id, workspace_id, id)?;
        state.claims_taken += 1;
        let name = state.claims_taken.to_string();
        state.claims.insert(
            id.to_string(),
            Claim {
                name: name.clone(),
                until: now + CLAIM_SECS,
            },
        );
        Some(Claimed::new(card, name))
    }

    async fn put_claimed(&self, claimed: &Claimed) -> anyhow::Result<()> {
        let state = self.kept();
        anyhow::ensure!(state.holds(claimed, unix_now()), NOT_ITS_HOLDER);
        self.rewrite(&claimed.card)?;
        state.wake(&claimed.card.id);
        Ok(())
    }

    async fn release(&self, claimed: &Claimed) -> anyhow::Result<()> {
        let mut state = self.kept();
        anyhow::ensure!(state.holds(claimed, unix_now()), NOT_ITS_HOLDER);
        self.rewrite(&claimed.card)?;
        state.claims.remove(&claimed.card.id);
        state.wake(&claimed.card.id);
        Ok(())
    }

    async fn settle(
        &self,
        claimed: &Claimed,
        settled: &Settled,
        answer: Option<&str>,
    ) -> anyhow::Result<bool> {
        Ok(self.settle_now(claimed, settled, answer, None))
    }

    async fn settled(
        &self,
        org_id: &str,
        workspace_id: &str,
        id: &str,
    ) -> anyhow::Result<Option<Settled>> {
        let now = unix_now();
        Ok(self
            .kept()
            .settled
            .get(id)
            .map(|entry| &entry.settled)
            .filter(|s| {
                s.organization_id == org_id && s.workspace_id == workspace_id && s.expires_at > now
            })
            .cloned())
    }

    async fn answer(
        &self,
        org_id: &str,
        workspace_id: &str,
        id: &str,
    ) -> anyhow::Result<Option<String>> {
        Ok(self
            .kept()
            .settled
            .get(id)
            .filter(|entry| {
                entry.settled.organization_id == org_id
                    && entry.settled.workspace_id == workspace_id
            })
            .and_then(|entry| entry.answer.clone()))
    }

    async fn collect(&self, settled: &Settled) -> bool {
        let mut state = self.kept();
        // A record that ran out has nothing left to read again.
        let Some(entry) = state.settled.get_mut(&settled.id) else {
            return true;
        };
        entry.settled.collected = true;
        let key = same_key(
            &settled.workspace_id,
            &settled.session_id,
            &settled.fingerprint,
        );
        // Only its own: a newer call with the same fingerprint keeps its entry.
        if state.same_id(&key) == Some(&settled.id) {
            state.drop_same(&key);
        }
        true
    }

    async fn subscribe_steps(
        &self,
        org_id: &str,
        workspace_id: &str,
        id: &str,
    ) -> NewApprovalReceiver {
        let mut state = self.kept();
        let there =
            self.kept_card(org_id, workspace_id, id).is_some() || state.has_settled(id, unix_now());
        let rx = if there {
            state
                .wakes
                .entry(id.to_string())
                .or_insert_with(|| broadcast::channel(BROADCAST_CAPACITY).0)
                .subscribe()
        } else {
            // No entry is made for an id that is not there (an agent can ask
            // about any id). A receiver whose sender is gone wakes at once.
            broadcast::channel(1).0.subscribe()
        };
        Box::new(InMemoryNewApprovalWait { rx })
    }

    async fn due(&self, now: u64, limit: usize) -> Vec<Due> {
        let state = self.kept();
        self.pending
            .iter()
            .filter(|a| match a.kept.as_ref().map(|kept| &kept.state) {
                Some(KeptState::Waiting) => a.expires_at <= now,
                Some(KeptState::Sending { .. }) => true,
                None => false,
            })
            // A claimed call is in somebody's hands.
            .filter(|a| !state.claimed(&a.id, now))
            .take(limit)
            .map(|a| Due {
                organization_id: a.organization_id.clone(),
                workspace_id: a.workspace_id.clone(),
                id: a.id.clone(),
            })
            .collect()
    }
}

/// The card of a kept call that waits, of organization `org` and vault
/// `ws`, for this crate's tests.
#[cfg(test)]
pub(crate) fn waiting_card(id: &str, session: &str, fingerprint: &str) -> PendingApproval {
    let now = unix_now();
    PendingApproval {
        id: id.to_string(),
        organization_id: "org".to_string(),
        workspace_id: "ws".to_string(),
        session_id: session.to_string(),
        session_name: "Session".to_string(),
        method: "POST".to_string(),
        scheme: "https".to_string(),
        host: "api.example.com".to_string(),
        path: "/v1/things".to_string(),
        headers: HashMap::new(),
        body_preview: None,
        summary: None,
        raw_body: None,
        app: None,
        batch: None,
        rule_id: None,
        always_allow_tool: None,
        kept: Some(Kept {
            fingerprint: fingerprint.to_string(),
            state: KeptState::Waiting,
            log_id: format!("log-{id}"),
            triggered_at: "2026-01-01T00:00:00Z".to_string(),
            unreachable: false,
            command_only: false,
        }),
        command: None,
        created_at: now,
        expires_at: now + KEEP_SECS,
    }
}

#[cfg(test)]
mod tests {
    use super::waiting_card as card;
    use super::*;
    use crate::{ApprovalStore, InMemoryApprovalStore};

    fn store() -> InMemoryApprovalStore {
        InMemoryApprovalStore::new()
    }

    /// The room `card` takes when it is kept with the sealed call `call`.
    fn room_of(card: &PendingApproval, call: &str) -> u64 {
        call_room(call, &serde_json::to_string(card).expect("a card is JSON"))
    }

    /// Take the call of `card`, which nobody holds.
    async fn claim(store: &InMemoryApprovalStore, card: &PendingApproval) -> Claimed {
        store
            .claim(&card.organization_id, &card.workspace_id, &card.id)
            .await
            .expect("claimed")
    }

    /// Claim the call of `card` and end it as `outcome` at `at`.
    async fn settle_at(
        store: &InMemoryApprovalStore,
        card: &PendingApproval,
        outcome: Outcome,
        at: u64,
    ) -> Settled {
        let claimed = claim(store, card).await;
        let settled = Settled::of(card, outcome, at).expect("a kept card");
        let wrote = store
            .settle(&claimed, &settled, Some("sealed-answer"))
            .await
            .expect("settles");
        assert!(wrote, "the card was there to settle");
        settled
    }

    async fn settle_as(store: &InMemoryApprovalStore, card: &PendingApproval, outcome: Outcome) {
        settle_at(store, card, outcome, unix_now()).await;
    }

    #[tokio::test]
    async fn a_kept_call_is_listed_and_its_call_read_back() {
        let store = store();
        let a = card("a1", "s1", "fp1");
        assert_eq!(store.keep(&a, "sealed").await.unwrap(), Keep::Stored);
        assert_eq!(store.list_pending("org", "ws").await, vec![a.clone()]);
        assert_eq!(
            store.kept_call("org", "ws", "a1").await.as_deref(),
            Some("sealed")
        );
    }

    #[tokio::test]
    async fn the_same_call_of_the_same_session_is_one_card() {
        let store = store();
        store.keep(&card("a1", "s1", "fp1"), "c").await.unwrap();
        assert_eq!(
            store.keep(&card("a2", "s1", "fp1"), "c").await.unwrap(),
            Keep::Same("a1".to_string())
        );
        assert!(store
            .get_kept("org", "ws", "a2")
            .await
            .expect("the store answers")
            .is_none());
        // Another session's identical call is its own.
        assert_eq!(
            store.keep(&card("a3", "s2", "fp1"), "c").await.unwrap(),
            Keep::Stored
        );
        assert_eq!(
            store.same_call("org", "ws", "s1", "fp1").await.as_deref(),
            Some("a1")
        );
    }

    #[tokio::test]
    async fn a_session_keeps_no_more_than_its_cap() {
        let store = store();
        for n in 0..SESSION_MAX {
            let stored = store
                .keep(&card(&format!("a{n}"), "s1", &format!("fp{n}")), "c")
                .await
                .unwrap();
            assert_eq!(stored, Keep::Stored);
        }
        assert_eq!(
            store
                .keep(&card("over", "s1", "fp-over"), "c")
                .await
                .unwrap(),
            Keep::Full
        );
        // The cap is a session's own.
        assert_eq!(
            store
                .keep(&card("other", "s2", "fp-over"), "c")
                .await
                .unwrap(),
            Keep::Stored
        );
    }

    #[tokio::test]
    async fn a_vault_keeps_no_more_than_its_cap_across_sessions() {
        let store = store();
        for n in 0..VAULT_MAX {
            let session = format!("s{}", n % 10);
            let stored = store
                .keep(&card(&format!("a{n}"), &session, &format!("fp{n}")), "c")
                .await
                .unwrap();
            assert_eq!(stored, Keep::Stored);
        }
        assert_eq!(
            store.keep(&card("over", "fresh", "fp"), "c").await.unwrap(),
            Keep::Full
        );
        // Another vault has its own room.
        let mut elsewhere = card("elsewhere", "fresh", "fp");
        elsewhere.workspace_id = "ws2".to_string();
        assert_eq!(store.keep(&elsewhere, "c").await.unwrap(), Keep::Stored);
    }

    #[tokio::test]
    async fn an_organization_takes_no_more_room_than_it_has() {
        let store = store();
        assert!(store.take_room("org", ORG_BYTES_MAX - 10).await);
        assert!(!store.take_room("org", 11).await, "more than is left");
        // A refusal takes nothing: what is left is still there.
        assert!(store.take_room("org", 10).await);
        assert!(!store.take_room("org", 1).await);
        // Another organization has its own.
        assert!(store.take_room("org2", ORG_BYTES_MAX).await);
    }

    /// What all organizations put in together has a bound of its own: with
    /// none of the store's room left, an organization with all of its own
    /// takes nothing, and its call is not stored.
    #[tokio::test]
    async fn all_organizations_together_take_no_more_room_than_the_store_has() {
        let store = store();
        let room = room_of(&card("a", "s1", "fp-a"), "c");
        for n in 1..STORE_BYTES_MAX / ORG_BYTES_MAX {
            assert!(store.take_room(&format!("org{n}"), ORG_BYTES_MAX).await);
        }
        let left = STORE_BYTES_MAX % ORG_BYTES_MAX + ORG_BYTES_MAX;
        assert!(store.take_room("last", left - room - 10).await);
        assert!(
            !store.take_room("fresh", room + 11).await,
            "more than the store has left"
        );
        // A refusal takes nothing: a call and ten bytes still fit.
        assert_eq!(
            store.keep(&card("a", "s1", "fp-a"), "c").await.unwrap(),
            Keep::Stored
        );
        assert!(store.take_room("fresh", 10).await);
        assert!(!store.take_room("fresh", 1).await);
        assert_eq!(
            store.keep(&card("b", "s1", "fp-b"), "c").await.unwrap(),
            Keep::NoRoom
        );
        assert!(store
            .get_kept("org", "ws", "b")
            .await
            .expect("the store answers")
            .is_none());
    }

    /// A call takes its room in the step that stores it, and only then:
    /// one over its session's cap, one its session already has, and one
    /// its organization has no room for, store nothing and take none.
    #[tokio::test]
    async fn only_a_call_that_is_stored_takes_room() {
        let store = store();
        let waiting: Vec<PendingApproval> = (0..SESSION_MAX)
            .map(|n| card(&format!("a{n}"), "s1", &format!("fp{n}")))
            .collect();
        let one_more = card("b1", "s2", "fp-b1");
        let room: u64 = waiting
            .iter()
            .chain([&one_more])
            .map(|card| room_of(card, "c"))
            .sum();
        assert!(store.take_room("org", ORG_BYTES_MAX - room).await);
        for waiting in &waiting {
            assert_eq!(store.keep(waiting, "c").await.unwrap(), Keep::Stored);
        }
        // Room for one call is left, and neither of these takes it.
        assert_eq!(
            store
                .keep(&card("over", "s1", "fp-over"), "c")
                .await
                .unwrap(),
            Keep::Full
        );
        assert_eq!(
            store.keep(&card("again", "s1", "fp0"), "c").await.unwrap(),
            Keep::Same("a0".to_string())
        );
        assert_eq!(store.keep(&one_more, "c").await.unwrap(), Keep::Stored);
        // None is left now: the next is not stored, and leaves nothing.
        assert_eq!(
            store.keep(&card("b2", "s2", "fp-b2"), "c").await.unwrap(),
            Keep::NoRoom
        );
        assert!(store
            .get_kept("org", "ws", "b2")
            .await
            .expect("the store answers")
            .is_none());
        assert_eq!(store.same_call("org", "ws", "s2", "fp-b2").await, None);
        assert!(!store.take_room("org", 1).await);
    }

    /// A card is counted by what it holds in the store, not by a guess: a
    /// body of control characters is 8 KiB on the card and six times that
    /// in its JSON. A small card takes less than the 8 KiB once counted
    /// for every card.
    #[tokio::test]
    async fn a_call_takes_room_for_its_card_as_it_is_stored() {
        let mut large = card("a1", "s1", "fp1");
        large.raw_body = Some(crate::RawBody {
            text: "\u{1}".repeat(8 * 1024),
            truncated: true,
            binary: false,
            redacted: false,
        });
        let json = serde_json::to_string(&large).unwrap();
        assert!(json.len() > 40 * 1024, "the card's JSON is {}", json.len());
        let room = "sealed".len() as u64 + json.len() as u64 + CALL_ROOM_OVERHEAD;
        assert_eq!(room_of(&large, "sealed"), room);

        let store = store();
        assert!(store.take_room("org", ORG_BYTES_MAX - room).await);
        assert_eq!(store.keep(&large, "sealed").await.unwrap(), Keep::Stored);
        assert!(
            !store.take_room("org", 1).await,
            "it took less than it holds"
        );

        let mut small = card("a2", "s2", "fp2");
        small.organization_id = "org2".to_string();
        let room = room_of(&small, "sealed");
        assert!(room < "sealed".len() as u64 + 8 * 1024);
        assert!(store.take_room("org2", ORG_BYTES_MAX - room).await);
        assert_eq!(store.keep(&small, "sealed").await.unwrap(), Keep::Stored);
        assert!(!store.take_room("org2", 1).await);
    }

    /// A settled record that ran out goes with the entry that points at
    /// it, and with no other: not another session's, and not a newer call
    /// of the same session with the same fingerprint.
    #[tokio::test]
    async fn a_record_that_ran_out_takes_only_its_own_entry_with_it() {
        let store = store();
        let now = unix_now();
        let ran_out = now - SETTLED_SECS - 1;

        // Collected and sent again: the entry is the newer call's.
        let old = card("a1", "s1", "fp1");
        store.keep(&old, "c").await.unwrap();
        let settled = settle_at(&store, &old, Outcome::Answered, ran_out).await;
        store.collect(&settled).await;
        assert_eq!(
            store.keep(&card("a2", "s1", "fp1"), "c").await.unwrap(),
            Keep::Stored
        );
        // Another session's same call, settled and still kept.
        let other = card("b1", "s2", "fp1");
        store.keep(&other, "c").await.unwrap();
        settle_as(&store, &other, Outcome::Answered).await;
        // Never collected: the entry is still its own.
        let lone = card("c1", "s3", "fp1");
        store.keep(&lone, "c").await.unwrap();
        settle_at(&store, &lone, Outcome::Denied, ran_out).await;
        assert!(store.may_have_calls("org", "ws", "s3").await);

        store.kept().drop_expired(now);

        {
            let state = store.kept();
            assert!(!state.settled.contains_key("a1"));
            assert!(!state.settled.contains_key("c1"));
            assert!(state.settled.contains_key("b1"));
        }
        assert!(!store.may_have_calls("org", "ws", "s3").await);
        assert_eq!(
            store.same_call("org", "ws", "s1", "fp1").await.as_deref(),
            Some("a2")
        );
        assert_eq!(
            store.same_call("org", "ws", "s2", "fp1").await.as_deref(),
            Some("b1")
        );
    }

    /// Room is counted where it was taken, and counts until its window is
    /// the last of [`ROOM_WINDOWS`]: longer than anything kept lives.
    #[test]
    fn room_comes_back_when_its_window_no_longer_counts() {
        let mut state = InMemoryKept::default();
        let start = 1_000 * ROOM_WINDOW_SECS;
        assert!(state.take_room("org", ORG_BYTES_MAX, start));
        // Every window that still reaches back to it counts it.
        let last_counted = start + (ROOM_WINDOWS - 1) * ROOM_WINDOW_SECS;
        assert!(!state.take_room("org", 1, last_counted));
        // Longer than a kept call and its answer can live.
        assert!(last_counted - start >= KEEP_SECS + 2 * CLAIM_SECS + SETTLED_SECS);
        let after = start + ROOM_WINDOWS * ROOM_WINDOW_SECS;
        assert!(state.take_room("org", ORG_BYTES_MAX, after));

        // Windows that no longer count are dropped with what ran out.
        state.drop_expired(after + ROOM_WINDOWS * ROOM_WINDOW_SECS);
        assert!(state.room.is_empty());
        assert!(state.store_room.0.is_empty());
    }

    /// The store's room is taken with the organization's or not at all, and
    /// comes back as an organization's does.
    #[test]
    fn the_stores_room_is_taken_with_the_organizations_or_not_at_all() {
        let mut state = InMemoryKept::default();
        let start = 1_000 * ROOM_WINDOW_SECS;
        assert!(state.take_room("org", ORG_BYTES_MAX, start));
        assert!(!state.take_room("org", 1, start));
        assert_eq!(
            state.store_room.bytes(),
            ORG_BYTES_MAX,
            "the organization's refusal took some of the store's room"
        );
        state.store_room.add(room_window(start), STORE_BYTES_MAX);
        assert!(!state.take_room("fresh", 1, start));
        assert_eq!(
            state.room.get("fresh").map_or(0, Taken::bytes),
            0,
            "the store's refusal took some of the organization's room"
        );
        let after = start + ROOM_WINDOWS * ROOM_WINDOW_SECS;
        assert!(state.take_room("fresh", 1, after));
        assert_eq!(state.store_room.bytes(), 1);
    }

    #[tokio::test]
    async fn one_caller_claims_a_call_until_it_is_released() {
        let store = store();
        let a = card("a1", "s1", "fp1");
        store.keep(&a, "c").await.unwrap();
        let claimed = claim(&store, &a).await;
        assert_eq!(claimed.card, a);
        assert!(store.claim("org", "ws", "a1").await.is_none());
        store.release(&claimed).await.unwrap();
        assert!(store.claim("org", "ws", "a1").await.is_some());
    }

    /// A claim that ran out is nobody's. Its holder, held up past it, writes
    /// nothing: not while the call is in no hands, not into the hands that
    /// have it since, and not over what became of it.
    #[tokio::test]
    async fn a_holder_whose_claim_ran_out_writes_nothing() {
        let store = store();
        let a = card("a1", "s1", "fp1");
        store.keep(&a, "c").await.unwrap();
        let late = claim(&store, &a).await;
        let mut sending = late.clone();
        sending.card.kept.as_mut().expect("a kept card").state =
            KeptState::Sending { approved_by: None };
        let cancelled = Settled::of(&a, Outcome::Cancelled, unix_now()).expect("a kept card");
        let writes_nothing = |when: &'static str| {
            let (store, a, late, sending, cancelled) = (&store, &a, &late, &sending, &cancelled);
            async move {
                assert!(
                    !store.settle(late, cancelled, None).await.unwrap(),
                    "{when}"
                );
                assert!(store.release(late).await.is_err(), "{when}");
                assert!(store.put_claimed(sending).await.is_err(), "{when}");
                assert_eq!(
                    store
                        .get_kept("org", "ws", "a1")
                        .await
                        .expect("the store answers"),
                    Some(a.clone())
                );
            }
        };

        store.kept().claims.get_mut("a1").expect("its claim").until = 0;
        writes_nothing("its claim ran out").await;

        // The sweep takes the call: a claim of its own.
        let now = claim(&store, &a).await;
        assert_ne!(now.claim(), late.claim());
        writes_nothing("the call is in other hands").await;
        // Still in those hands, which end it.
        assert!(store.claim("org", "ws", "a1").await.is_none());
        let answered = Settled::of(&a, Outcome::Answered, unix_now()).expect("a kept card");
        assert!(store.settle(&now, &answered, None).await.unwrap());

        assert!(!store.settle(&late, &cancelled, None).await.unwrap());
        let settled = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("settled");
        assert_eq!(settled.outcome, Outcome::Answered);
    }

    #[tokio::test]
    async fn another_workspace_reads_nothing_of_a_kept_call() {
        let store = store();
        let a = card("a1", "s1", "fp1");
        store.keep(&a, "c").await.unwrap();
        assert!(store
            .get_kept("org", "other", "a1")
            .await
            .expect("the store answers")
            .is_none());
        assert!(store
            .get_kept("other", "ws", "a1")
            .await
            .expect("the store answers")
            .is_none());
        assert!(store.kept_call("org", "other", "a1").await.is_none());
        assert!(store.claim("org", "other", "a1").await.is_none());
        settle_as(&store, &a, Outcome::Answered).await;
        assert!(store
            .settled("org", "other", "a1")
            .await
            .expect("the store answers")
            .is_none());
        assert!(store
            .answer("org", "other", "a1")
            .await
            .expect("the store answers")
            .is_none());
        assert!(store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .is_some());
    }

    #[tokio::test]
    async fn settling_removes_the_card_and_wakes_whoever_waits() {
        let store = store();
        let a = card("a1", "s1", "fp1");
        store.keep(&a, "c").await.unwrap();
        let wake = store.subscribe_steps("org", "ws", "a1").await;
        settle_as(&store, &a, Outcome::Answered).await;
        assert!(wake.wait(std::time::Duration::from_secs(1)).await);
        assert!(store
            .get_kept("org", "ws", "a1")
            .await
            .expect("the store answers")
            .is_none());
        assert!(store.kept_call("org", "ws", "a1").await.is_none());
        let settled = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("settled");
        assert_eq!(settled.outcome, Outcome::Answered);
        assert_eq!(
            store
                .answer("org", "ws", "a1")
                .await
                .expect("the store answers")
                .as_deref(),
            Some("sealed-answer")
        );
    }

    #[tokio::test]
    async fn a_call_settles_once() {
        let store = store();
        let a = card("a1", "s1", "fp1");
        store.keep(&a, "c").await.unwrap();
        let claimed = claim(&store, &a).await;
        let unknown = Settled::of(&a, Outcome::Unknown, unix_now()).expect("a kept card");
        assert!(store
            .settle(&claimed, &unknown, Some("sealed-answer"))
            .await
            .unwrap());
        // Whoever settled it writes nothing over that.
        let late = Settled::of(&a, Outcome::Answered, unix_now()).expect("a kept card");
        assert!(!store.settle(&claimed, &late, Some("late")).await.unwrap());
        let settled = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("settled");
        assert_eq!(settled.outcome, Outcome::Unknown);
        assert_eq!(
            store
                .answer("org", "ws", "a1")
                .await
                .expect("the store answers")
                .as_deref(),
            Some("sealed-answer")
        );
        // Nor does it bring the card back by saying it is sending or waiting.
        let mut sending = claimed.clone();
        sending.card.kept.as_mut().expect("a kept card").state =
            KeptState::Sending { approved_by: None };
        assert!(store.put_claimed(&sending).await.is_err());
        assert!(store.release(&claimed).await.is_err());
        assert!(store
            .get_kept("org", "ws", "a1")
            .await
            .expect("the store answers")
            .is_none());
    }

    #[tokio::test]
    async fn each_step_of_a_call_wakes_whoever_waits() {
        let store = store();
        let a = card("a1", "s1", "fp1");
        store.keep(&a, "c").await.unwrap();
        let second = std::time::Duration::from_secs(1);

        let wake = store.subscribe_steps("org", "ws", "a1").await;
        let mut claimed = claim(&store, &a).await;
        if let Some(kept) = claimed.card.kept.as_mut() {
            kept.state = KeptState::Sending { approved_by: None };
        }
        store.put_claimed(&claimed).await.unwrap();
        assert!(wake.wait(second).await, "sending");

        let wake = store.subscribe_steps("org", "ws", "a1").await;
        store.release(&claimed).await.unwrap();
        assert!(wake.wait(second).await, "waiting again");
    }

    #[tokio::test]
    async fn waiting_on_an_id_that_is_not_there_wakes_at_once_and_keeps_nothing() {
        let store = store();
        let wake = store.subscribe_steps("org", "ws", "nope").await;
        assert!(wake.wait(std::time::Duration::from_secs(1)).await);
        assert!(store.kept().wakes.is_empty());
        // Another workspace's call is not there either.
        store.keep(&card("a1", "s1", "fp1"), "c").await.unwrap();
        store.subscribe_steps("org", "other", "a1").await;
        assert!(store.kept().wakes.is_empty());
    }

    /// A card with no call behind it (a call that was not kept, stopped
    /// for its command) is a kept card in every way but that: listed, told
    /// from the same call sent again, taking the room of its card alone,
    /// and ended like any other.
    #[tokio::test]
    async fn a_card_with_no_call_behind_it_is_kept_like_any_other() {
        let store = store();
        let mut a = card("a1", "s1", "fp1");
        a.kept.as_mut().expect("a kept card").command_only = true;
        let room = call_room("", &serde_json::to_string(&a).expect("a card is JSON"));
        assert!(store.take_room("org", ORG_BYTES_MAX - room).await);

        assert_eq!(store.keep(&a, "").await.unwrap(), Keep::Stored);
        assert!(!store.take_room("org", 1).await, "it took less room");
        assert_eq!(store.list_pending("org", "ws").await, vec![a.clone()]);
        assert_eq!(
            store.kept_call("org", "ws", "a1").await.as_deref(),
            Some("")
        );
        assert_eq!(
            store.keep(&card("a2", "s1", "fp1"), "").await.unwrap(),
            Keep::Same("a1".to_string())
        );

        // Its command approved: the card goes, and the same call is a new
        // one.
        settle_as(&store, &a, Outcome::CommandApproved).await;
        assert!(store.list_pending("org", "ws").await.is_empty());
        assert_eq!(store.same_call("org", "ws", "s1", "fp1").await, None);
    }

    #[tokio::test]
    async fn an_ended_call_is_the_same_call_until_its_outcome_is_collected() {
        for outcome in [
            Outcome::Answered,
            Outcome::Unknown,
            Outcome::Denied,
            Outcome::Expired,
        ] {
            let store = store();
            let a = card("a1", "s1", "fp1");
            store.keep(&a, "c").await.unwrap();
            settle_as(&store, &a, outcome).await;
            assert_eq!(
                store.keep(&card("a2", "s1", "fp1"), "c").await.unwrap(),
                Keep::Same("a1".to_string()),
                "{outcome:?}"
            );
            let settled = store
                .settled("org", "ws", "a1")
                .await
                .expect("the store answers")
                .expect("settled");
            store.collect(&settled).await;
            assert!(
                store
                    .settled("org", "ws", "a1")
                    .await
                    .expect("the store answers")
                    .expect("kept")
                    .collected
            );
            assert_eq!(
                store.keep(&card("a2", "s1", "fp1"), "c").await.unwrap(),
                Keep::Stored,
                "{outcome:?}"
            );
            // Reading the old outcome again leaves the new call's entry alone.
            store.collect(&settled).await;
            assert_eq!(
                store.same_call("org", "ws", "s1", "fp1").await.as_deref(),
                Some("a2")
            );
        }
    }

    #[tokio::test]
    async fn a_call_its_agent_cancelled_is_a_new_call_when_sent_again() {
        let store = store();
        let a = card("a1", "s1", "fp1");
        store.keep(&a, "c").await.unwrap();
        settle_as(&store, &a, Outcome::Cancelled).await;
        assert_eq!(
            store.keep(&card("a2", "s1", "fp1"), "c").await.unwrap(),
            Keep::Stored
        );
    }

    /// A method is as its call wrote it: one in another case is another
    /// method, which no service reads as a read.
    #[test]
    fn only_get_and_head_read() {
        for (method, want) in [
            ("GET", true),
            ("HEAD", true),
            ("POST", false),
            ("PUT", false),
            ("PATCH", false),
            ("DELETE", false),
            ("OPTIONS", false),
            ("get", false),
            ("", false),
        ] {
            assert_eq!(is_read(method), want, "{method:?}");
        }
    }

    /// A record that is read again is collected by nothing but a collect:
    /// the same call finds it until then, and a store keeps the word.
    #[tokio::test]
    async fn a_record_that_is_read_again_keeps_its_word_and_is_found_until_collected() {
        let store = store();
        let a = card("a1", "s1", "fp1");
        store.keep(&a, "c").await.unwrap();
        let claimed = claim(&store, &a).await;
        let settled = Settled {
            read_again: true,
            ..Settled::of(&a, Outcome::Answered, unix_now()).expect("a kept card")
        };
        assert!(store
            .settle(&claimed, &settled, Some("sealed-answer"))
            .await
            .expect("settles"));

        let kept = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("settled");
        assert!(kept.read_again && !kept.collected);
        assert_eq!(
            store.same_call("org", "ws", "s1", "fp1").await.as_deref(),
            Some("a1")
        );

        store.collect(&kept).await;
        let dropped = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("kept");
        assert!(dropped.read_again && dropped.collected);
        assert_eq!(store.same_call("org", "ws", "s1", "fp1").await, None);
    }

    /// A record that does not say is told once: the safe reading, since a
    /// call told once is never answered with an old answer.
    #[test]
    fn a_record_without_the_word_is_not_read_again() {
        let settled = Settled::of(&card("a1", "s1", "fp1"), Outcome::Answered, unix_now())
            .expect("a kept card");
        let mut json = serde_json::to_value(&settled).expect("json");
        json.as_object_mut()
            .expect("an object")
            .remove("read_again")
            .expect("the word");
        let read: Settled = serde_json::from_value(json).expect("read");
        assert!(!read.read_again);
    }

    /// What the gateway asks before it sends a call on: only a session with
    /// a call to find is looked at any closer.
    #[tokio::test]
    async fn a_session_may_have_calls_only_while_one_of_its_own_is_there_to_find() {
        let store = store();
        assert!(!store.may_have_calls("org", "ws", "s1").await);

        let a = card("a1", "s1", "fp1");
        store.keep(&a, "c").await.unwrap();
        assert!(store.may_have_calls("org", "ws", "s1").await);
        // Its own only: not another session's, not another vault's.
        assert!(!store.may_have_calls("org", "ws", "s2").await);
        assert!(!store.may_have_calls("org", "other", "s1").await);

        // Sent and not collected yet: still there to find.
        settle_as(&store, &a, Outcome::Answered).await;
        assert!(store.may_have_calls("org", "ws", "s1").await);
        let settled = store
            .settled("org", "ws", "a1")
            .await
            .expect("the store answers")
            .expect("settled");
        store.collect(&settled).await;
        assert!(!store.may_have_calls("org", "ws", "s1").await);

        // One of two gone leaves the other, and a cancelled call leaves none.
        let (b, c) = (card("b1", "s1", "fp2"), card("c1", "s1", "fp3"));
        store.keep(&b, "c").await.unwrap();
        store.keep(&c, "c").await.unwrap();
        settle_as(&store, &b, Outcome::Cancelled).await;
        assert!(store.may_have_calls("org", "ws", "s1").await);
        settle_as(&store, &c, Outcome::Cancelled).await;
        assert!(!store.may_have_calls("org", "ws", "s1").await);
    }

    #[tokio::test]
    async fn a_call_out_of_time_is_due_and_hidden_but_still_there() {
        let store = store();
        let mut a = card("a1", "s1", "fp1");
        a.expires_at = unix_now() - 1;
        store.keep(&a, "c").await.unwrap();
        assert!(store.get_pending("org", "ws", "a1").await.is_none());
        assert!(store.list_pending("org", "ws").await.is_empty());
        assert_eq!(
            store
                .get_kept("org", "ws", "a1")
                .await
                .expect("the store answers"),
            Some(a.clone())
        );
        let due = store.due(unix_now(), 10).await;
        assert_eq!(
            due,
            vec![Due {
                organization_id: "org".to_string(),
                workspace_id: "ws".to_string(),
                id: "a1".to_string()
            }]
        );
        // In somebody's hands: not due again.
        store.claim("org", "ws", "a1").await.expect("claimed");
        assert!(store.due(unix_now(), 10).await.is_empty());
    }

    #[tokio::test]
    async fn a_call_left_mid_send_is_due_once_its_claim_runs_out() {
        let store = store();
        let a = card("a1", "s1", "fp1");
        store.keep(&a, "c").await.unwrap();
        let mut claimed = claim(&store, &a).await;
        if let Some(kept) = claimed.card.kept.as_mut() {
            kept.state = KeptState::Sending { approved_by: None };
        }
        store.put_claimed(&claimed).await.unwrap();
        assert!(store.due(unix_now(), 10).await.is_empty());
        assert_eq!(store.due(unix_now() + CLAIM_SECS + 1, 10).await.len(), 1);
    }

    #[test]
    fn a_kept_card_reads_back_from_its_json() {
        let a = card("a1", "s1", "fp1");
        let json = serde_json::to_string(&a).unwrap();
        assert!(json.contains(r#""state":"waiting""#));
        assert_eq!(serde_json::from_str::<PendingApproval>(&json).unwrap(), a);

        let mut sending = a;
        if let Some(kept) = sending.kept.as_mut() {
            kept.state = KeptState::Sending {
                approved_by: Some("u1".to_string()),
            };
        }
        let json = serde_json::to_string(&sending).unwrap();
        assert_eq!(
            serde_json::from_str::<PendingApproval>(&json).unwrap(),
            sending
        );
    }
}

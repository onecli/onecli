//! One watch per agent session for what it keeps open: every WebSocket,
//! every open-lane tunnel, and every response that is still streaming
//! ([`crate::session_stream`]).
//!
//! None of these carries a request the gateway could ask about again, so
//! each is closed when its session can no longer be used: over
//! (ended, run out) or paused (its starter cannot use the vault now). It
//! can stay open for hours, so asking the database every few seconds for
//! as long as it is open would cost by the connection-hour. This watch
//! reads when there is a reason to:
//!
//! - once when it starts, which also gives the session's end date;
//! - at that end date, by a timer. A later date read then (the session was
//!   given more time) arms the timer again and closes nothing;
//! - when the session's vault is flushed in this process, which the API
//!   does after it ends a session, gives it more time, or changes who may
//!   use the vault ([`Open::vault_flushed`]);
//! - once a [`TICK`], for a change nobody told this process about.
//!
//! When the flush subscription was reopened, messages may have been lost:
//! every watch reads again, each at its own moment inside [`SPREAD`], so a
//! thousand sessions do not ask in one instant.
//!
//! A read that fails closes nothing when the last thing known is that the
//! session lives (a flush, a tick). At the end date the last thing known
//! is that the session ends now, so a read that fails there closes.
//!
//! So: told, closed within [`SPREAD`]. Run out, at its end date. Not told,
//! within a [`TICK`] and a [`SPREAD`].
//!
//! Invariants, as for a held request's watch ([`super::held_watch`]):
//! - a session has at most one watch in a map at a time;
//! - a watch that ends for any reason, a panic included, takes its entry
//!   with it, so no waiter is left on a watch nobody runs;
//! - a waiter is released only by an answer that the session stopped. A
//!   watch that goes without one is asked for again.
//!
//! An open WebSocket also carries a call of its own: the upgrade, with the
//! services it used. The same flushes, and a [`TICK`], have it checked
//! again ([`no_longer_allowed`]), so it is closed when a new upgrade would
//! no longer be let through with them.

use std::future::Future;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use dashmap::mapref::entry::Entry;
use dashmap::DashMap;
use tokio::sync::{broadcast, watch};
use tokio::time::Instant;

use super::held_watch::Stopped;

/// How often a watch reads with nobody having told it anything.
pub(super) const TICK: Duration = Duration::from_secs(60);

/// The time within which every watch reads again after the flush
/// subscription was reopened, each at its own moment.
pub(super) const SPREAD: Duration = Duration::from_secs(10);

/// The soonest a timer is armed again after a read. The end date is read
/// from the database and the timer runs on this machine's clock: when this
/// clock is a little ahead, the read at the date still says "live".
const SOONEST_AGAIN: Duration = Duration::from_millis(250);

/// How many flushes can wait for one watch before it is told only that it
/// missed some. It then reads as after a reopened subscription.
const WAKES_KEPT: usize = 1024;

/// What one read of a session says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Read {
    /// A new connection would be accepted. `ends_in` is the time left to
    /// its end date, `None` for a session that stops only when it is ended.
    Live {
        ends_in: Option<Duration>,
    },
    Stopped(Stopped),
    /// The database could not be asked.
    Failed,
}

/// What wakes the watches.
#[derive(Debug, Clone)]
enum Wake {
    /// This vault was flushed.
    Vault(Arc<str>),
    /// Flushes may have been lost: every vault.
    All,
}

/// Why a watch reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reason {
    /// It started, it was told, or a tick came. The last thing known is
    /// that the session lives.
    Ask,
    /// The session's end date came.
    EndDate,
}

type Watches = DashMap<String, Arc<watch::Sender<Option<Stopped>>>>;

/// The watches that run, by session, and the way to wake them.
pub(super) struct Open {
    watches: Watches,
    wakes: broadcast::Sender<Wake>,
}

/// The watches of this process.
pub(super) static OPEN: LazyLock<Open> = LazyLock::new(Open::new);

impl Open {
    fn new() -> Self {
        Self {
            watches: DashMap::new(),
            wakes: broadcast::channel(WAKES_KEPT).0,
        }
    }

    /// A vault was flushed: the watches of its sessions read now.
    pub(super) fn vault_flushed(&self, vault_id: &str) {
        // An error means no watch runs, which is fine.
        let _ = self.wakes.send(Wake::Vault(Arc::from(vault_id)));
    }

    /// Flushes may have been lost: every watch reads, inside [`SPREAD`].
    pub(super) fn flushes_may_be_lost(&self) {
        let _ = self.wakes.send(Wake::All);
    }
}

/// Completes when `read` has answered why the session `key` names has
/// stopped, with that answer. Every caller with the same key shares one
/// watch. A caller that is dropped just leaves.
pub(super) async fn stopped<C, F>(
    open: &'static Open,
    key: String,
    vault_id: String,
    read: C,
) -> Stopped
where
    C: Fn() -> F + Clone + Send + 'static,
    F: Future<Output = Read> + Send + 'static,
{
    loop {
        let mut answer = join(open, &key, &vault_id, read.clone());
        let stopped = answer.wait_for(Option::is_some).await.map(|why| *why);
        if let Ok(Some(why)) = stopped {
            return why;
        }
        // The watch went without an answer. Join the next one.
    }
}

/// Join the session's watch, starting it when there is none. Decided under
/// the map's lock for the key, so two callers never start two.
fn join<C, F>(
    open: &'static Open,
    key: &str,
    vault_id: &str,
    read: C,
) -> watch::Receiver<Option<Stopped>>
where
    C: Fn() -> F + Send + 'static,
    F: Future<Output = Read> + Send + 'static,
{
    match open.watches.entry(key.to_string()) {
        Entry::Occupied(running) => running.get().subscribe(),
        Entry::Vacant(none) => {
            let (sender, answer) = watch::channel(None);
            let sender = Arc::new(sender);
            none.insert(Arc::clone(&sender));
            // Subscribed here, before the first read, so a flush that comes
            // while that read runs is not lost.
            let wakes = open.wakes.subscribe();
            let leave = Leave {
                watches: &open.watches,
                key: key.to_string(),
                sender,
            };
            // Not joined on purpose: the watch ends itself.
            tokio::spawn(run(leave, Arc::from(vault_id), wakes, read));
            answer
        }
    }
}

/// Takes a watch's entry out of the map when the watch ends, however it
/// ends. Its waiters then see the sender gone and join the next watch.
struct Leave {
    watches: &'static Watches,
    key: String,
    sender: Arc<watch::Sender<Option<Stopped>>>,
}

impl Drop for Leave {
    fn drop(&mut self) {
        self.watches
            .remove_if(&self.key, |_, held| Arc::ptr_eq(held, &self.sender));
    }
}

/// What one check of an open connection's own call says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Allowed {
    /// A new connection would be let through with what this one carries.
    Yes,
    /// It would not.
    No,
    /// The check could not answer: the database could not be asked, or the
    /// session stopped, which the session's own watch answers.
    Unknown,
}

/// Completes when `check` answers that what an open connection carries
/// would no longer be let through. `check` runs when this starts, when
/// `vault_id` is flushed in this process, at this connection's moment
/// inside [`SPREAD`] after flushes may have been lost, and a [`TICK`] after
/// the last check, whatever it answered. The tick is for a change nobody
/// told this process about: the API's flush is best effort, and a flush
/// signal can be lost on its way to another process. A check goes through
/// the cache a new connection reads, so a connection costs at most one
/// read of its vault's services, rules and permissions a [`TICK`], and a
/// change nobody told is seen within the cache's lifetime and a [`TICK`].
/// `key` picks the moment in the spread.
pub(super) async fn no_longer_allowed<C, F>(open: &Open, vault_id: &str, key: &str, check: C)
where
    C: Fn() -> F,
    F: Future<Output = Allowed>,
{
    // Subscribed before the first check, so a flush that comes while it
    // runs is not lost.
    let mut wakes = open.wakes.subscribe();
    let mut listening = true;
    loop {
        if check().await == Allowed::No {
            return;
        }
        // Allowed, or no answer: either way the next check is a tick away,
        // unless something tells this process sooner.
        let mut next_check = Instant::now() + TICK;
        loop {
            tokio::select! {
                () = tokio::time::sleep_until(next_check) => break,
                wake = wakes.recv(), if listening => match wake {
                    Ok(Wake::Vault(flushed)) if *flushed == *vault_id => break,
                    // Another vault's flush.
                    Ok(Wake::Vault(_)) => {}
                    // Flushes were lost, on the subscription or because
                    // this check fell behind: check at this connection's
                    // moment.
                    Ok(Wake::All) | Err(broadcast::error::RecvError::Lagged(_)) => {
                        next_check = next_check.min(Instant::now() + moment_in_spread(key));
                    }
                    // The sender is the process's own and never goes. If it
                    // did, the tick still comes.
                    Err(broadcast::error::RecvError::Closed) => listening = false,
                },
            }
        }
    }
}

/// The own moment inside [`SPREAD`] of `key`, a session or an open
/// connection: the same for one key, different from one key to the next.
fn moment_in_spread(key: &str) -> Duration {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    key.hash(&mut hasher);
    let spread_ms = u64::try_from(SPREAD.as_millis()).unwrap_or(u64::MAX);
    Duration::from_millis(hasher.finish() % spread_ms)
}

/// One session's watch: read, then wait for the next reason to read, until
/// the session has stopped or nobody waits.
async fn run<C, F>(leave: Leave, vault_id: Arc<str>, mut wakes: broadcast::Receiver<Wake>, read: C)
where
    C: Fn() -> F,
    F: Future<Output = Read>,
{
    let mut ends_at: Option<Instant> = None;
    let mut reason = Reason::Ask;
    loop {
        match read().await {
            Read::Stopped(why) => {
                leave.sender.send_replace(Some(why));
                return;
            }
            Read::Live { ends_in } => {
                ends_at = ends_in.map(|left| Instant::now() + left.max(SOONEST_AGAIN));
            }
            // The last thing known is that the session ends now.
            Read::Failed if reason == Reason::EndDate => {
                leave.sender.send_replace(Some(Stopped::Over));
                return;
            }
            // The last thing known is that it lives. Its end date stands.
            Read::Failed => {}
        }

        let mut next_ask = Instant::now() + TICK;
        reason = loop {
            let end_date = async {
                match ends_at {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                () = leave.sender.closed() => return,
                () = end_date => break Reason::EndDate,
                () = tokio::time::sleep_until(next_ask) => break Reason::Ask,
                wake = wakes.recv() => match wake {
                    Ok(Wake::Vault(flushed)) if flushed == vault_id => break Reason::Ask,
                    // Another vault's flush.
                    Ok(Wake::Vault(_)) => {}
                    // Flushes were lost, on the subscription or because
                    // this watch fell behind: read at this session's moment.
                    Ok(Wake::All) | Err(broadcast::error::RecvError::Lagged(_)) => {
                        next_ask = next_ask.min(Instant::now() + moment_in_spread(&leave.key));
                    }
                    // The sender is the process's own and never goes. If it
                    // did, the date and the tick still stand.
                    Err(broadcast::error::RecvError::Closed) => {
                        wakes = wakes.resubscribe();
                    }
                },
            }
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    fn fresh() -> &'static Open {
        Box::leak(Box::new(Open::new()))
    }

    const KEY: &str = "org\0s1";
    const VAULT: &str = "v1";

    /// A session whose reads are written by the test: each read takes the
    /// next answer, and the last one is given for ever. Counts the reads.
    #[derive(Clone)]
    struct Session {
        answers: Arc<Mutex<Vec<Read>>>,
        reads: Arc<AtomicUsize>,
    }

    impl Session {
        fn answering(answers: &[Read]) -> Self {
            Self {
                answers: Arc::new(Mutex::new(answers.to_vec())),
                reads: Arc::new(AtomicUsize::new(0)),
            }
        }
        fn now_answers(&self, answer: Read) {
            *self.answers.lock().expect("answers") = vec![answer];
        }
        fn reads(&self) -> usize {
            self.reads.load(Ordering::SeqCst)
        }
        fn reader(&self) -> impl Fn() -> std::future::Ready<Read> + Clone + Send + 'static {
            let session = self.clone();
            move || {
                session.reads.fetch_add(1, Ordering::SeqCst);
                let mut answers = session.answers.lock().expect("answers");
                let answer = if answers.len() > 1 {
                    answers.remove(0)
                } else {
                    answers[0]
                };
                std::future::ready(answer)
            }
        }
        fn watched(&self, open: &'static Open) -> tokio::task::JoinHandle<Stopped> {
            tokio::spawn(stopped(
                open,
                KEY.to_string(),
                VAULT.to_string(),
                self.reader(),
            ))
        }
    }

    const LIVE: Read = Read::Live { ends_in: None };
    const OVER: Read = Read::Stopped(Stopped::Over);

    /// Let the spawned watch run up to its next wait.
    async fn settle() {
        tokio::time::sleep(Duration::from_millis(1)).await;
    }

    /// A response body that joined the watch and is then dropped half way
    /// (its client went) leaves: the watch ends and its entry is gone.
    #[tokio::test(start_paused = true)]
    async fn a_streaming_body_that_joined_and_is_dropped_leaves_no_watch() {
        use futures_util::StreamExt;
        let open = fresh();
        let session = Session::answering(&[LIVE]);
        let upstream = futures_util::stream::pending::<
            Result<hyper::body::Frame<hyper::body::Bytes>, context::BodyError>,
        >();
        let mut body = crate::session_stream::ends_with_its_session(
            upstream,
            stopped(open, KEY.to_string(), VAULT.to_string(), session.reader()),
        );
        // Younger than the wait: it has not joined, nothing was read.
        let young = tokio::time::timeout(Duration::from_millis(500), body.next()).await;
        assert!(young.is_err(), "the upstream holds");
        assert_eq!((session.reads(), open.watches.len()), (0, 0));
        // Past the wait: it joined, and the watch read once.
        let joined = tokio::time::timeout(Duration::from_secs(5), body.next()).await;
        assert!(joined.is_err(), "a live session's body is not cut");
        assert_eq!((session.reads(), open.watches.len()), (1, 1));

        drop(body);
        settle().await;
        assert_eq!(
            open.watches.len(),
            0,
            "the watch left with its last listener"
        );
        // And it reads no more.
        tokio::time::sleep(Duration::from_secs(600)).await;
        assert_eq!(session.reads(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn an_open_connection_costs_one_read_an_hour_of_ticks_not_one_every_few_seconds() {
        let open = fresh();
        let session = Session::answering(&[LIVE]);
        let socket = session.watched(open);
        tokio::time::sleep(Duration::from_secs(3601)).await;
        // The read at the start, then one a tick: 61, where a read every
        // 3 seconds would be 1200.
        assert_eq!(session.reads(), 61);
        assert!(!socket.is_finished());
        socket.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn told_by_its_vaults_flush_it_reads_at_once() {
        let open = fresh();
        let session = Session::answering(&[LIVE]);
        let socket = session.watched(open);
        settle().await;
        assert_eq!(session.reads(), 1);

        // Another vault's flush is not this session's.
        open.vault_flushed("another-vault");
        settle().await;
        assert_eq!(session.reads(), 1);

        session.now_answers(Read::Stopped(Stopped::Paused));
        let told = Instant::now();
        open.vault_flushed(VAULT);
        assert_eq!(socket.await.expect("the watch"), Stopped::Paused);
        assert!(told.elapsed() < Duration::from_millis(5));
        assert_eq!(session.reads(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn not_told_it_is_closed_at_the_next_tick() {
        let open = fresh();
        let session = Session::answering(&[LIVE]);
        let socket = session.watched(open);
        settle().await;
        let ended = Instant::now();
        session.now_answers(OVER);
        assert_eq!(socket.await.expect("the watch"), Stopped::Over);
        assert!(ended.elapsed() <= TICK);
    }

    #[tokio::test(start_paused = true)]
    async fn at_its_end_date_it_is_closed_with_no_tick_and_nobody_telling() {
        let open = fresh();
        let left = Duration::from_secs(20);
        let session = Session::answering(&[
            Read::Live {
                ends_in: Some(left),
            },
            OVER,
        ]);
        let started = Instant::now();
        let socket = session.watched(open);
        assert_eq!(socket.await.expect("the watch"), Stopped::Over);
        assert_eq!(started.elapsed(), left);
        assert_eq!(session.reads(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn given_more_time_and_not_told_it_stays_open_past_its_old_date() {
        let open = fresh();
        let session = Session::answering(&[
            Read::Live {
                ends_in: Some(Duration::from_secs(20)),
            },
            // The read at the old date finds a later one.
            Read::Live {
                ends_in: Some(Duration::from_secs(3600)),
            },
        ]);
        let socket = session.watched(open);
        tokio::time::sleep(Duration::from_secs(30)).await;
        assert!(!socket.is_finished(), "closed at the date it no longer has");
        assert_eq!(session.reads(), 2);
        socket.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn a_read_that_fails_when_told_or_at_a_tick_closes_nothing() {
        let open = fresh();
        let session = Session::answering(&[LIVE]);
        let socket = session.watched(open);
        settle().await;
        session.now_answers(Read::Failed);

        open.vault_flushed(VAULT);
        tokio::time::sleep(TICK * 3).await;

        assert!(!socket.is_finished(), "a failed read closed the connection");
        assert!(session.reads() >= 4, "it stopped asking");
        // The database is back and the session is over: the next tick says.
        session.now_answers(OVER);
        assert_eq!(socket.await.expect("the watch"), Stopped::Over);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_read_keeps_the_end_date_it_knew() {
        let open = fresh();
        let session = Session::answering(&[
            Read::Live {
                ends_in: Some(Duration::from_secs(90)),
            },
            // The tick at 60 s cannot ask. The date at 90 s still stands.
            Read::Failed,
        ]);
        let started = Instant::now();
        let socket = session.watched(open);
        assert_eq!(socket.await.expect("the watch"), Stopped::Over);
        assert_eq!(started.elapsed(), Duration::from_secs(90));
    }

    #[tokio::test(start_paused = true)]
    async fn a_read_that_fails_at_the_end_date_closes() {
        let open = fresh();
        let left = Duration::from_secs(20);
        let session = Session::answering(&[
            Read::Live {
                ends_in: Some(left),
            },
            Read::Failed,
        ]);
        let started = Instant::now();
        let socket = session.watched(open);
        // Over, not paused: the date it knew has come.
        assert_eq!(socket.await.expect("the watch"), Stopped::Over);
        assert_eq!(started.elapsed(), left);
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_reopened_subscription_every_watch_reads_inside_the_spread() {
        let open = fresh();
        let sessions: Vec<_> = (0..200)
            .map(|n| {
                let session = Session::answering(&[LIVE]);
                let socket = tokio::spawn(stopped(
                    open,
                    format!("org\0s{n}"),
                    format!("v{n}"),
                    session.reader(),
                ));
                (session, socket)
            })
            .collect();
        settle().await;

        open.flushes_may_be_lost();
        // Not all in one instant.
        settle().await;
        let at_once = sessions.iter().filter(|(s, _)| s.reads() == 2).count();
        assert!(at_once < 20, "{at_once} of 200 read in the same instant");
        // And every one inside the spread.
        tokio::time::sleep(SPREAD).await;
        for (session, socket) in &sessions {
            assert_eq!(session.reads(), 2);
            socket.abort();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn every_connection_of_a_session_shares_one_watch_and_it_goes_with_the_last() {
        let open = fresh();
        let session = Session::answering(&[LIVE]);
        let sockets: Vec<_> = (0..50).map(|_| session.watched(open)).collect();
        tokio::time::sleep(TICK + TICK / 2).await;
        assert_eq!(open.watches.len(), 1);
        assert_eq!(session.reads(), 2, "one read for the session, not fifty");

        for socket in &sockets {
            socket.abort();
        }
        tokio::time::sleep(TICK * 3).await;
        assert!(open.watches.is_empty(), "a watch nobody waits on kept on");
        assert_eq!(session.reads(), 2, "it read after the last one left");
    }

    #[tokio::test(start_paused = true)]
    async fn a_watch_that_dies_leaves_no_waiter_behind() {
        let open = fresh();
        let reads = Arc::new(AtomicUsize::new(0));
        let read = {
            let reads = Arc::clone(&reads);
            move || {
                let n = reads.fetch_add(1, Ordering::SeqCst) + 1;
                assert!(n != 1, "the first read fails, as a bug in a read would");
                std::future::ready(OVER)
            }
        };
        // The first watch panics on its first read. The waiter joins the
        // next watch, which answers.
        let why = tokio::time::timeout(
            TICK,
            stopped(open, KEY.to_string(), VAULT.to_string(), read),
        )
        .await
        .expect("the waiter was left on a watch nobody runs");
        assert_eq!(why, Stopped::Over);
        assert!(open.watches.is_empty());
    }

    // An open connection's own check ([`no_longer_allowed`]).

    /// An open connection's call whose checks are written by the test: each
    /// check takes the next answer, and the last one is given for ever.
    /// Counts the checks.
    #[derive(Clone)]
    struct Call {
        answers: Arc<Mutex<Vec<Allowed>>>,
        checks: Arc<AtomicUsize>,
    }

    impl Call {
        fn answering(answers: &[Allowed]) -> Self {
            Self {
                answers: Arc::new(Mutex::new(answers.to_vec())),
                checks: Arc::new(AtomicUsize::new(0)),
            }
        }
        fn now_answers(&self, answer: Allowed) {
            *self.answers.lock().expect("answers") = vec![answer];
        }
        fn checks(&self) -> usize {
            self.checks.load(Ordering::SeqCst)
        }
        fn checker(&self) -> impl Fn() -> std::future::Ready<Allowed> + Send + 'static {
            let call = self.clone();
            move || {
                call.checks.fetch_add(1, Ordering::SeqCst);
                let mut answers = call.answers.lock().expect("answers");
                let answer = if answers.len() > 1 {
                    answers.remove(0)
                } else {
                    answers[0]
                };
                std::future::ready(answer)
            }
        }
        /// Watched on the test's vault, under `key`.
        fn open_as(&self, open: &'static Open, key: String) -> tokio::task::JoinHandle<()> {
            let check = self.checker();
            tokio::spawn(async move { no_longer_allowed(open, VAULT, &key, check).await })
        }
        fn open(&self, open: &'static Open) -> tokio::task::JoinHandle<()> {
            self.open_as(open, "org\0s1\0host\0/path".to_string())
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_call_no_longer_allowed_when_it_opens_is_closed_at_once() {
        let open = fresh();
        let call = Call::answering(&[Allowed::No]);
        let started = Instant::now();
        call.open(open).await.expect("the check");
        assert_eq!(started.elapsed(), Duration::ZERO);
        assert_eq!(call.checks(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn an_allowed_call_is_checked_again_once_a_tick() {
        let open = fresh();
        let call = Call::answering(&[Allowed::Yes]);
        let socket = call.open(open);
        settle().await;
        assert_eq!(call.checks(), 1, "the check when it opened");
        // Nothing tells it anything: the next check is a tick later, not
        // sooner.
        tokio::time::sleep(TICK - Duration::from_millis(2)).await;
        assert_eq!(call.checks(), 1, "checked again before a tick");
        tokio::time::sleep(Duration::from_millis(2)).await;
        settle().await;
        assert_eq!(call.checks(), 2, "not checked again at the tick");
        // And again each tick, while it is allowed.
        tokio::time::sleep(TICK * 10).await;
        settle().await;
        assert_eq!(call.checks(), 12);
        assert!(!socket.is_finished());
        // A change nobody told this process about is found at a tick.
        call.now_answers(Allowed::No);
        let found = Instant::now();
        tokio::time::timeout(TICK * 2, socket)
            .await
            .expect("a call no longer allowed was not closed on a tick")
            .expect("the check");
        assert!(found.elapsed() <= TICK);
    }

    #[tokio::test(start_paused = true)]
    async fn told_by_its_vaults_flush_a_call_is_checked_at_once() {
        let open = fresh();
        let call = Call::answering(&[Allowed::Yes]);
        let socket = call.open(open);
        settle().await;
        assert_eq!(call.checks(), 1);

        // Another vault's flush is not this call's.
        open.vault_flushed("another-vault");
        settle().await;
        assert_eq!(call.checks(), 1);

        // Its own vault's flush, with nothing changed: checked, kept.
        open.vault_flushed(VAULT);
        settle().await;
        assert_eq!(call.checks(), 2);
        assert!(!socket.is_finished());

        call.now_answers(Allowed::No);
        let told = Instant::now();
        open.vault_flushed(VAULT);
        socket.await.expect("the check");
        assert!(told.elapsed() < Duration::from_millis(5));
        assert_eq!(call.checks(), 3);
    }

    /// It listens before its first check: a flush that comes while that
    /// check runs has it checked again.
    #[tokio::test(start_paused = true)]
    async fn a_flush_during_the_first_check_is_not_lost() {
        let open = fresh();
        let checks = Arc::new(AtomicUsize::new(0));
        let check = {
            let checks = Arc::clone(&checks);
            move || {
                let n = checks.fetch_add(1, Ordering::SeqCst) + 1;
                if n == 1 {
                    // The change lands, and the vault is flushed, while the
                    // first check reads what was there before it.
                    open.vault_flushed(VAULT);
                    std::future::ready(Allowed::Yes)
                } else {
                    std::future::ready(Allowed::No)
                }
            }
        };
        tokio::time::timeout(TICK * 10, no_longer_allowed(open, VAULT, "k", check))
            .await
            .expect("the flush during the first check was lost");
        assert_eq!(checks.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_check_that_cannot_answer_is_asked_again_a_tick_later() {
        let open = fresh();
        let call = Call::answering(&[Allowed::Unknown, Allowed::Unknown, Allowed::No]);
        let started = Instant::now();
        tokio::time::timeout(TICK * 10, call.open(open))
            .await
            .expect("a check that could not answer was not asked again")
            .expect("the check");
        assert_eq!(started.elapsed(), TICK * 2);
        assert_eq!(call.checks(), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn a_check_that_cannot_answer_is_asked_again_at_once_when_told() {
        let open = fresh();
        let call = Call::answering(&[Allowed::Unknown, Allowed::No]);
        let socket = call.open(open);
        settle().await;
        let told = Instant::now();
        open.vault_flushed(VAULT);
        socket.await.expect("the check");
        assert!(told.elapsed() < Duration::from_millis(5));
        assert_eq!(call.checks(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_reopened_subscription_every_call_is_checked_inside_the_spread() {
        let open = fresh();
        let calls: Vec<_> = (0..200)
            .map(|n| {
                let call = Call::answering(&[Allowed::Yes]);
                let socket = call.open_as(open, format!("org\0s{n}\0host\0/path"));
                (call, socket)
            })
            .collect();
        settle().await;

        open.flushes_may_be_lost();
        // Not all in one instant.
        settle().await;
        let at_once = calls.iter().filter(|(c, _)| c.checks() == 2).count();
        assert!(at_once < 20, "{at_once} of 200 checked in the same instant");
        // And every one inside the spread, once.
        tokio::time::sleep(SPREAD).await;
        for (call, socket) in &calls {
            assert_eq!(call.checks(), 2);
            socket.abort();
        }
    }

    /// A check that fell behind the flushes may have missed its vault's:
    /// it checks inside the spread, as after a reopened subscription.
    #[tokio::test(start_paused = true)]
    async fn a_call_that_falls_behind_the_flushes_is_checked_inside_the_spread() {
        let open = fresh();
        let call = Call::answering(&[Allowed::Yes]);
        let socket = call.open(open);
        settle().await;
        // More flushes than are kept, none of them its own, with the check
        // given no turn to read them.
        for _ in 0..=WAKES_KEPT {
            open.vault_flushed("another-vault");
        }
        tokio::time::sleep(SPREAD).await;
        assert_eq!(call.checks(), 2);
        socket.abort();
    }
}

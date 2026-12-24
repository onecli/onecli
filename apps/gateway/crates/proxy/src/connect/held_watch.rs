//! One watch per agent session, shared by every request of it that is held
//! for an approval.
//!
//! A held request must stop waiting when its session can no longer be
//! used: over (ended, run out) or paused (its starter cannot use the vault
//! now). Each one asking the database for itself would cost by the held
//! request: a session with a thousand calls held would ask a thousand
//! times a tick for one answer. Here the first held request of a session
//! starts a watch, the others join it, and the watch goes when its session
//! has stopped or when nobody waits on it any more. The cost is by the
//! session.
//!
//! A held request waits minutes at most, so a short tick is cheap. What a
//! session keeps open for hours (a WebSocket, a tunnel) has its own watch,
//! which does not ask on a tick like this one ([`super::open_watch`]).
//!
//! Invariants:
//! - a session has at most one watch in a map at a time;
//! - a watch that ends for any reason, a panic included, takes its entry
//!   with it, so no waiter is left on a watch nobody runs;
//! - a waiter is released only by an answer that the session stopped. A
//!   watch that goes without one is asked for again.

use std::future::Future;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use dashmap::mapref::entry::Entry;
use dashmap::DashMap;
use tokio::sync::watch;

/// How often a watch asks whether its session can still be used.
const INTERVAL: Duration = Duration::from_secs(3);

/// Why a session can no longer be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stopped {
    /// Ended or run out. It does not come back.
    Over,
    /// Its starter cannot use its vault now. It works again when its
    /// starter can.
    Paused,
}

impl Stopped {
    /// The word the request log carries for a call that ended this way.
    #[must_use]
    pub fn reason(self) -> &'static str {
        match self {
            Self::Over => "session_over",
            Self::Paused => "session_paused",
        }
    }
}

/// The watches that run, by session. The value is the sending half: why
/// the session stopped is sent once, when it has.
pub(super) type Watches = DashMap<String, Arc<watch::Sender<Option<Stopped>>>>;

/// The watches of this process.
pub(super) static WATCHES: LazyLock<Watches> = LazyLock::new(DashMap::new);

/// The key of one session's watch. Ids hold no NUL, so two pairs never
/// make one key.
pub(super) fn key(organization_id: &str, session_id: &str) -> String {
    format!("{organization_id}\0{session_id}")
}

/// Completes when `why_stopped` has answered why the session `key` names
/// has stopped, with that answer. Every caller with the same key shares one
/// watch, so `why_stopped` runs once a tick for all of them. A caller that
/// is dropped just leaves.
pub(super) async fn stopped<C, F>(watches: &'static Watches, key: String, why_stopped: C) -> Stopped
where
    C: Fn() -> F + Clone + Send + 'static,
    F: Future<Output = Option<Stopped>> + Send + 'static,
{
    loop {
        let mut answer = join(watches, &key, why_stopped.clone());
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
    watches: &'static Watches,
    key: &str,
    why_stopped: C,
) -> watch::Receiver<Option<Stopped>>
where
    C: Fn() -> F + Send + 'static,
    F: Future<Output = Option<Stopped>> + Send + 'static,
{
    match watches.entry(key.to_string()) {
        Entry::Occupied(running) => running.get().subscribe(),
        Entry::Vacant(none) => {
            let (sender, answer) = watch::channel(None);
            let sender = Arc::new(sender);
            none.insert(Arc::clone(&sender));
            // Not joined on purpose: the watch ends itself.
            tokio::spawn(run(watches, key.to_string(), sender, why_stopped));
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

/// One session's watch: ask once a tick until the session has stopped or
/// nobody waits.
async fn run<C, F>(
    watches: &'static Watches,
    key: String,
    sender: Arc<watch::Sender<Option<Stopped>>>,
    why_stopped: C,
) where
    C: Fn() -> F,
    F: Future<Output = Option<Stopped>>,
{
    let leave = Leave {
        watches,
        key,
        sender,
    };
    loop {
        tokio::time::sleep(INTERVAL).await;
        if leave.sender.receiver_count() == 0 {
            return;
        }
        if let Some(why) = why_stopped().await {
            leave.sender.send_replace(Some(why));
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn fresh() -> &'static Watches {
        Box::leak(Box::new(DashMap::new()))
    }

    /// A check that counts how often it is asked, and says "over" from the
    /// `over_at`-th time on.
    fn counted(
        asked: &Arc<AtomicUsize>,
        over_at: usize,
    ) -> impl Fn() -> std::future::Ready<Option<Stopped>> + Clone + Send + 'static {
        let asked = Arc::clone(asked);
        move || {
            std::future::ready(
                (asked.fetch_add(1, Ordering::SeqCst) + 1 >= over_at).then_some(Stopped::Over),
            )
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_thousand_held_calls_of_one_session_cost_the_questions_of_one() {
        let watches = fresh();
        let asked = Arc::new(AtomicUsize::new(0));
        let held: Vec<_> = (0..1_000)
            .map(|_| tokio::spawn(stopped(watches, key("org", "s1"), counted(&asked, 4))))
            .collect();

        for call in held {
            call.await.expect("a held call's watch ended in a panic");
        }

        assert_eq!(
            asked.load(Ordering::SeqCst),
            4,
            "one question a tick for the session, not one for each held call"
        );
        assert!(
            watches.is_empty(),
            "the watch stayed after its session stopped"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn the_watch_goes_when_the_last_held_call_goes() {
        let watches = fresh();
        let asked = Arc::new(AtomicUsize::new(0));
        let held: Vec<_> = (0..5)
            .map(|_| {
                tokio::spawn(stopped(
                    watches,
                    key("org", "s1"),
                    counted(&asked, usize::MAX),
                ))
            })
            .collect();
        tokio::time::sleep(INTERVAL * 2 + INTERVAL / 2).await;
        assert_eq!(watches.len(), 1);
        assert_eq!(asked.load(Ordering::SeqCst), 2);

        for call in &held {
            call.abort();
        }
        tokio::time::sleep(INTERVAL * 5).await;

        assert!(watches.is_empty(), "a watch nobody waits on kept running");
        assert_eq!(
            asked.load(Ordering::SeqCst),
            2,
            "it asked after the last one left"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn each_session_has_its_own_watch_and_its_own_answer() {
        let watches = fresh();
        let (first, second) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let over_soon = tokio::spawn(stopped(watches, key("org", "s1"), counted(&first, 1)));
        let never = tokio::spawn(stopped(
            watches,
            key("org", "s2"),
            counted(&second, usize::MAX),
        ));

        over_soon.await.expect("the first session's watch panicked");
        tokio::time::sleep(INTERVAL * 3).await;

        assert!(
            !never.is_finished(),
            "one session's end released another's call"
        );
        assert_eq!(first.load(Ordering::SeqCst), 1);
        never.abort();
    }

    /// A session of one organization and a session of another with the
    /// same id do not share a watch.
    #[test]
    fn the_key_holds_the_organization() {
        assert_ne!(key("org-a", "s1"), key("org-b", "s1"));
        assert_ne!(key("org", "s1"), key("org", "s2"));
        // The separator is one an id never holds, so the pair reads one way.
        assert_ne!(key("ab", "c"), key("a", "bc"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_watch_that_dies_leaves_no_waiter_behind() {
        let watches = fresh();
        let asked = Arc::new(AtomicUsize::new(0));
        let check = {
            let asked = Arc::clone(&asked);
            move || {
                let n = asked.fetch_add(1, Ordering::SeqCst) + 1;
                assert!(
                    n != 1,
                    "the first question fails, as a bug in a check would"
                );
                std::future::ready((n >= 3).then_some(Stopped::Over))
            }
        };

        // The first watch panics on its first question. The waiter joins
        // the next watch, which answers.
        tokio::time::timeout(INTERVAL * 10, stopped(watches, key("org", "s1"), check))
            .await
            .expect("the waiter was left on a watch nobody runs");

        assert_eq!(asked.load(Ordering::SeqCst), 3);
        assert!(watches.is_empty());
    }
}

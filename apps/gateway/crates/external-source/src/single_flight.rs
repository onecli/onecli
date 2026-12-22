//! One piece of work in flight per key: the first caller does it, the others
//! wait for their turn and then find what it left behind (a value kept, a
//! session installed).
//!
//! A key's lock lives in the map only while someone holds or awaits it: the
//! last [`Turn`] out removes it, also when its caller is dropped mid-wait or
//! mid-work, so the map never keeps keys nobody uses.

use std::sync::Arc;

use dashmap::DashMap;
use tokio::sync::{Mutex, OwnedMutexGuard};

type Slot = Arc<Mutex<()>>;

#[derive(Default)]
pub(crate) struct SingleFlight {
    slots: DashMap<Box<str>, Slot>,
}

impl SingleFlight {
    /// Wait for `key`'s turn. Holding the returned [`Turn`] makes every
    /// other caller for `key` wait.
    pub(crate) async fn turn<'a>(&'a self, key: &'a str) -> Turn<'a> {
        let slot = Arc::clone(self.slots.entry(key.into()).or_default().value());
        // Made before the wait, so a caller dropped while waiting still
        // gives the slot back.
        let release = Release {
            slots: &self.slots,
            key,
            slot: Arc::clone(&slot),
        };
        Turn {
            _held: slot.lock_owned().await,
            _release: release,
        }
    }

    #[cfg(test)]
    pub(crate) fn is_empty(&self) -> bool {
        self.slots.is_empty()
    }
}

/// A key's turn. Fields drop in order: the lock first, then the slot.
pub(crate) struct Turn<'a> {
    _held: OwnedMutexGuard<()>,
    _release: Release<'a>,
}

/// Removes the key's slot when it is still this one, so a newer slot for the
/// key is never removed in its place.
struct Release<'a> {
    slots: &'a DashMap<Box<str>, Slot>,
    key: &'a str,
    slot: Slot,
}

impl Drop for Release<'_> {
    fn drop(&mut self) {
        // Only when no one else holds the slot: a waiter that cloned it
        // still needs it to be the key's slot while it waits.
        self.slots.remove_if(self.key, |_, held| {
            Arc::ptr_eq(held, &self.slot) && Arc::strong_count(held) <= 2
        });
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use super::*;

    #[tokio::test(start_paused = true)]
    async fn one_holder_at_a_time_per_key_and_the_map_empties() {
        let flight = SingleFlight::default();
        let inside = AtomicUsize::new(0);
        let most = AtomicUsize::new(0);
        let work = || async {
            let _turn = flight.turn("k").await;
            let now = inside.fetch_add(1, Ordering::SeqCst) + 1;
            most.fetch_max(now, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(10)).await;
            inside.fetch_sub(1, Ordering::SeqCst);
        };
        futures_util::future::join_all((0..8).map(|_| work())).await;
        assert_eq!(most.load(Ordering::SeqCst), 1);
        assert!(flight.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_caller_dropped_while_waiting_leaves_nothing_behind() {
        let flight = SingleFlight::default();
        let held = flight.turn("k").await;
        let waiting = tokio::time::timeout(Duration::from_millis(5), flight.turn("k")).await;
        assert!(waiting.is_err(), "it waited, then was dropped");
        drop(held);
        assert!(flight.is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn keys_do_not_wait_for_each_other() {
        let flight = SingleFlight::default();
        let _a = flight.turn("a").await;
        let b = tokio::time::timeout(Duration::from_millis(5), flight.turn("b")).await;
        assert!(b.is_ok());
    }
}

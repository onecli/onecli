//! The levels of a source a session browsed lately, names only.
//!
//! A picker pages and filters one level many times in a row. Each provider
//! keeps a [`Listings`] in its session, so that burst is one call to the
//! provider, and the listings go when their session does.

use std::sync::Arc;
use std::time::Duration;

use dashmap::DashMap;
use tokio::time::Instant;

use crate::single_flight::SingleFlight;
use crate::value_cache::ValueCache;
use crate::{SourceEntry, SourceError};

/// How long a listed level is kept.
const LISTING_TTL: Duration = Duration::from_secs(60);

/// The levels a session listed lately, by parent id: names only, each whole,
/// kept for [`LISTING_TTL`], so paging and searching a level is one list
/// call, not one per page or keystroke. A failure is never kept. They go
/// with their session.
#[derive(Default)]
pub(crate) struct Listings {
    kept: DashMap<Box<str>, (Instant, Arc<[SourceEntry]>)>,
    in_flight: SingleFlight,
}

impl Listings {
    /// One level: the listing kept in the window, else one call to `list`
    /// at a time. The session's rest ([`ValueCache`]) holds here as for a
    /// read: no call while it rests, and a limited or unreachable API
    /// starts one.
    pub(crate) async fn get_or_list<F, Fut>(
        &self,
        parent: &str,
        values: &ValueCache,
        list: F,
    ) -> Result<Arc<[SourceEntry]>, SourceError>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Vec<SourceEntry>, SourceError>>,
    {
        if let Some(kept) = self.fresh(parent) {
            return Ok(kept);
        }
        let _turn = self.in_flight.turn(parent).await;
        if let Some(kept) = self.fresh(parent) {
            return Ok(kept);
        }
        // Inside the turn, so a listing that waited behind one that started
        // a rest does not call either.
        if let Some(error) = values.resting(Instant::now()) {
            return Err(error);
        }
        let listed: Arc<[SourceEntry]> = list()
            .await
            .inspect_err(|error| {
                if matches!(error, SourceError::RateLimited | SourceError::Unavailable) {
                    values.rest(*error, Instant::now());
                }
            })?
            .into();
        let now = Instant::now();
        self.kept
            .retain(|_, (at, _)| now.duration_since(*at) < LISTING_TTL);
        self.kept.insert(parent.into(), (now, Arc::clone(&listed)));
        Ok(listed)
    }

    fn fresh(&self, parent: &str) -> Option<Arc<[SourceEntry]>> {
        let entry = self.kept.get(parent)?;
        let (at, listed) = &*entry;
        (Instant::now().duration_since(*at) < LISTING_TTL).then(|| Arc::clone(listed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::value_cache::ERROR_COOLDOWN;
    use crate::EntryKind;

    fn entry(name: &str) -> SourceEntry {
        SourceEntry {
            id: name.into(),
            kind: EntryKind::Item,
            name: name.into(),
            detail: None,
            source_ref: None,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_level_is_listed_once_per_window_and_a_failure_is_not_kept() {
        let listings = Listings::default();
        let asked = std::sync::atomic::AtomicUsize::new(0);
        let list = |answer: Result<&'static str, SourceError>| {
            let asked = &asked;
            move || async move {
                asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(20)).await;
                answer.map(|name| vec![entry(name)])
            }
        };
        let count = || asked.load(std::sync::atomic::Ordering::SeqCst);

        // A burst of pages or keystrokes: one list call.
        let values = ValueCache::new(Duration::from_secs(60));
        let pages = futures_util::future::join_all(
            (0..5).map(|_| listings.get_or_list("v1", &values, list(Ok("one")))),
        )
        .await;
        assert!(pages
            .iter()
            .all(|p| p.as_ref().is_ok_and(|e| e[0].name == "one")));
        assert_eq!(count(), 1);
        // Another level is its own call.
        listings
            .get_or_list("v2", &values, list(Ok("two")))
            .await
            .unwrap();
        assert_eq!(count(), 2);

        tokio::time::advance(LISTING_TTL + Duration::from_secs(1)).await;
        assert_eq!(
            listings
                .get_or_list("v1", &values, list(Err(SourceError::NotFound)))
                .await,
            Err(SourceError::NotFound)
        );
        assert_eq!(count(), 3);
        // The failure was not kept, and the stale listing is gone.
        assert_eq!(
            listings
                .get_or_list("v1", &values, list(Ok("again")))
                .await
                .unwrap()[0]
                .name,
            "again"
        );
        assert_eq!(count(), 4);
        assert_eq!(listings.kept.len(), 1, "expired levels are dropped");
    }

    #[tokio::test(start_paused = true)]
    async fn a_listing_keeps_the_sessions_rest() {
        let listings = Listings::default();
        let values = ValueCache::new(Duration::from_secs(60));
        let asked = std::sync::atomic::AtomicUsize::new(0);
        let list = |answer: Result<&'static str, SourceError>| {
            let asked = &asked;
            move || async move {
                asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(20)).await;
                answer.map(|name| vec![entry(name)])
            }
        };
        let count = || asked.load(std::sync::atomic::Ordering::SeqCst);

        // A limited API rests the session, and a listing that waited
        // behind that call does not call either.
        let (first, waiting) = tokio::join!(
            listings.get_or_list("v1", &values, list(Err(SourceError::RateLimited))),
            listings.get_or_list("v1", &values, list(Ok("one"))),
        );
        assert_eq!(first, Err(SourceError::RateLimited));
        assert_eq!(waiting, Err(SourceError::RateLimited));
        assert_eq!(count(), 1);
        assert_eq!(
            values.resting(Instant::now()),
            Some(SourceError::RateLimited)
        );
        // The rest holds for every level.
        assert_eq!(
            listings.get_or_list("v2", &values, list(Ok("two"))).await,
            Err(SourceError::RateLimited)
        );
        assert_eq!(count(), 1);

        // Once it ends, the API is asked again.
        tokio::time::advance(ERROR_COOLDOWN + Duration::from_secs(1)).await;
        assert_eq!(
            listings
                .get_or_list("v2", &values, list(Ok("two")))
                .await
                .unwrap()[0]
                .name,
            "two"
        );
        assert_eq!(count(), 2);

        // An unreachable API rests it too. A refusal does not.
        assert_eq!(
            listings
                .get_or_list("v3", &values, list(Err(SourceError::Unavailable)))
                .await,
            Err(SourceError::Unavailable)
        );
        assert_eq!(
            values.resting(Instant::now()),
            Some(SourceError::Unavailable)
        );
        tokio::time::advance(ERROR_COOLDOWN + Duration::from_secs(1)).await;
        assert_eq!(
            listings
                .get_or_list("v4", &values, list(Err(SourceError::NotFound)))
                .await,
            Err(SourceError::NotFound)
        );
        assert_eq!(values.resting(Instant::now()), None);
    }
}

//! The values one source session has read, kept in memory for a short while
//! so a request does not ask the provider every time.
//!
//! - A value found is kept for the positive window (`SOURCE_VALUE_CACHE_SECS`,
//!   300 s unless set).
//! - A reference that names nothing, or a value that is not header safe, is
//!   remembered for [`NEGATIVE_TTL`], so a broken key does not ask on every
//!   request.
//! - When the provider cannot be reached, refuses the connection or limits
//!   the rate, the whole session rests for [`ERROR_COOLDOWN`]: every reference
//!   answers that failure without asking.
//! - A value read is kept and returned only once the caller has verified it
//!   (its session still stands). A value that fails verification is dropped,
//!   and the session does not rest: the provider did answer.
//!
//! - Concurrent asks for one reference that is not kept share one fetch:
//!   the first asks the provider and the others wait for its answer, so a
//!   burst of requests is one provider call, not one each.
//!
//! Values are [`Secret`]s: redacted when printed and wiped when dropped. The
//! cache lives inside its session, so a session that is dropped (a
//! disconnect, a new connection, idle eviction) drops its values with it.

use std::sync::Mutex;
use std::time::Duration;

use crypto::Secret;
use dashmap::DashMap;
use tokio::time::Instant;

use crate::single_flight::SingleFlight;
use crate::{header_safe, SourceError, SourceRef};

/// How long a reference that found nothing is remembered.
pub(crate) const NEGATIVE_TTL: Duration = Duration::from_secs(30);
/// How long a session rests after the provider failed.
pub(crate) const ERROR_COOLDOWN: Duration = Duration::from_secs(60);
/// The positive window when `SOURCE_VALUE_CACHE_SECS` is not set.
const DEFAULT_TTL: Duration = Duration::from_secs(300);

/// The positive window, read once from `SOURCE_VALUE_CACHE_SECS`. A value
/// that is not a whole number of seconds keeps the default.
pub(crate) fn ttl_from_env() -> Duration {
    static TTL: std::sync::OnceLock<Duration> = std::sync::OnceLock::new();
    *TTL.get_or_init(|| parse_ttl(std::env::var("SOURCE_VALUE_CACHE_SECS").ok().as_deref()))
}

fn parse_ttl(setting: Option<&str>) -> Duration {
    setting
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map_or(DEFAULT_TTL, Duration::from_secs)
}

enum Entry {
    Found { value: Secret, until: Instant },
    Missing { error: SourceError, until: Instant },
}

impl Entry {
    fn until(&self) -> Instant {
        match self {
            Self::Found { until, .. } | Self::Missing { until, .. } => *until,
        }
    }
}

pub(crate) struct ValueCache {
    ttl: Duration,
    entries: DashMap<Box<str>, Entry>,
    /// The failure the session rests on, and until when.
    cooldown: Mutex<Option<(SourceError, Instant)>>,
    /// One fetch per reference at a time: who holds the turn asks the
    /// provider, everyone else waits and then reads what it kept.
    in_flight: SingleFlight,
}

impl ValueCache {
    pub(crate) fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            entries: DashMap::new(),
            cooldown: Mutex::new(None),
            in_flight: SingleFlight::default(),
        }
    }

    /// The value of `source_ref`: from memory while it is fresh, else from
    /// `fetch`, whose answer is then kept by the rules above. A value read
    /// is kept and returned only if `verify` then accepts it. A value that
    /// is not header safe is never returned.
    pub(crate) async fn get_or_fetch<F, Fut, V, VFut>(
        &self,
        source_ref: &SourceRef,
        fetch: F,
        verify: V,
    ) -> Result<Secret, SourceError>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Secret, SourceError>>,
        V: FnOnce() -> VFut,
        VFut: std::future::Future<Output = Result<(), SourceError>>,
    {
        if let Some(kept) = self.kept(source_ref, Instant::now()) {
            return kept;
        }

        let turn = self.in_flight.turn(source_ref.as_str()).await;
        // Whoever held the turn before may have kept the answer. The wait
        // can last a whole provider read, and the source may have been
        // disconnected or connected again meanwhile: a kept value is
        // returned only if `verify` accepts it now, as a value read here
        // would be. A kept failure needs no check. The turn is let go
        // first: this keeps nothing, so every waiter checks at once
        // rather than one after another.
        if let Some(kept) = self.kept(source_ref, Instant::now()) {
            drop(turn);
            let value = kept?;
            verify().await?;
            return Ok(value);
        }
        self.fetch_and_keep(source_ref, fetch, verify).await
    }

    /// What is kept for `source_ref` at `now`, or the failure the session
    /// rests on: `None` when the provider must be asked.
    fn kept(&self, source_ref: &SourceRef, now: Instant) -> Option<Result<Secret, SourceError>> {
        if let Some(entry) = self.entries.get(source_ref.as_str()) {
            match &*entry {
                Entry::Found { value, until } if *until > now => return Some(Ok(value.clone())),
                Entry::Missing { error, until } if *until > now => return Some(Err(*error)),
                _ => {}
            }
        }
        self.resting(now).map(Err)
    }

    /// Ask the provider and keep its answer by the rules above.
    async fn fetch_and_keep<F, Fut, V, VFut>(
        &self,
        source_ref: &SourceRef,
        fetch: F,
        verify: V,
    ) -> Result<Secret, SourceError>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Secret, SourceError>>,
        V: FnOnce() -> VFut,
        VFut: std::future::Future<Output = Result<(), SourceError>>,
    {
        let answer = fetch()
            .await
            .and_then(|value| header_safe(value).ok_or(SourceError::NotHeaderSafe));
        if answer.is_ok() {
            // Refused: nothing kept, and no rest (the provider answered).
            verify().await?;
        }
        let now = Instant::now();
        match &answer {
            Ok(value) => self.keep(
                source_ref,
                Entry::Found {
                    value: value.clone(),
                    until: now + self.ttl,
                },
            ),
            Err(error @ (SourceError::NotFound | SourceError::NotHeaderSafe)) => self.keep(
                source_ref,
                Entry::Missing {
                    error: *error,
                    until: now + NEGATIVE_TTL,
                },
            ),
            Err(
                error @ (SourceError::Unavailable
                | SourceError::RateLimited
                | SourceError::Rejected),
            ) => self.rest(*error, now),
            Err(_) => {}
        }
        answer
    }

    /// Forget what is kept for one reference, so the next use asks the
    /// provider again.
    pub(crate) fn forget(&self, source_ref: &SourceRef) {
        self.entries.remove(source_ref.as_str());
    }

    /// The failure the session rests on now, if any.
    pub(crate) fn resting(&self, now: Instant) -> Option<SourceError> {
        let cooldown = self
            .cooldown
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cooldown.filter(|(_, until)| *until > now).map(|(e, _)| e)
    }

    /// Rest the whole session on `error` for [`ERROR_COOLDOWN`].
    pub(crate) fn rest(&self, error: SourceError, now: Instant) {
        *self
            .cooldown
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some((error, now + ERROR_COOLDOWN));
    }

    /// End a rest early: the provider answered again.
    pub(crate) fn recovered(&self) {
        *self
            .cooldown
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }

    /// Drop every entry past its window, so a value does not stay in memory
    /// after its last use just because the session is busy.
    pub(crate) fn sweep(&self, now: Instant) {
        self.entries.retain(|_, entry| entry.until() > now);
    }

    fn keep(&self, source_ref: &SourceRef, entry: Entry) {
        self.entries.insert(source_ref.as_str().into(), entry);
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    fn op_ref(text: &str) -> SourceRef {
        crate::onepassword::parse_ref(text).expect("a valid reference")
    }

    impl ValueCache {
        /// [`ValueCache::get_or_fetch`] with nothing to verify.
        async fn get_or_fetch_unverified<F, Fut>(
            &self,
            source_ref: &SourceRef,
            fetch: F,
        ) -> Result<Secret, SourceError>
        where
            F: FnOnce() -> Fut,
            Fut: std::future::Future<Output = Result<Secret, SourceError>>,
        {
            self.get_or_fetch(source_ref, fetch, || async { Ok(()) })
                .await
        }
    }

    /// A fetch that answers `answer` and counts its calls.
    struct Provider {
        asked: AtomicUsize,
    }

    impl Provider {
        fn new() -> Self {
            Self {
                asked: AtomicUsize::new(0),
            }
        }
        async fn answer(&self, answer: Result<&str, SourceError>) -> Result<Secret, SourceError> {
            self.asked.fetch_add(1, Ordering::SeqCst);
            answer.map(Secret::new)
        }
        fn asked(&self) -> usize {
            self.asked.load(Ordering::SeqCst)
        }
    }

    #[test]
    fn the_window_reads_the_setting_or_keeps_the_default() {
        assert_eq!(parse_ttl(None), DEFAULT_TTL);
        assert_eq!(parse_ttl(Some("60")), Duration::from_secs(60));
        assert_eq!(parse_ttl(Some(" 10 ")), Duration::from_secs(10));
        for bad in ["", "-1", "5m", "1.5"] {
            assert_eq!(parse_ttl(Some(bad)), DEFAULT_TTL, "{bad}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_found_value_is_kept_for_the_window_then_read_again() {
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let r = op_ref("op://v/i/f");

        for _ in 0..3 {
            let value = cache
                .get_or_fetch_unverified(&r, || provider.answer(Ok("sk-one")))
                .await
                .expect("a value");
            assert_eq!(value, "sk-one");
        }
        assert_eq!(provider.asked(), 1);

        tokio::time::advance(Duration::from_secs(301)).await;
        let value = cache
            .get_or_fetch_unverified(&r, || provider.answer(Ok("sk-two")))
            .await
            .expect("a value");
        assert_eq!(value, "sk-two");
        assert_eq!(provider.asked(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn nothing_found_is_remembered_for_the_negative_window() {
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let r = op_ref("op://v/i/f");

        for _ in 0..2 {
            let answer = cache
                .get_or_fetch_unverified(&r, || provider.answer(Err(SourceError::NotFound)))
                .await;
            assert_eq!(answer, Err(SourceError::NotFound));
        }
        assert_eq!(provider.asked(), 1);

        tokio::time::advance(NEGATIVE_TTL + Duration::from_secs(1)).await;
        assert!(cache
            .get_or_fetch_unverified(&r, || provider.answer(Ok("now-here")))
            .await
            .is_ok());
        assert_eq!(provider.asked(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_value_that_is_not_header_safe_is_never_returned() {
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let r = op_ref("op://v/i/f");
        for _ in 0..2 {
            let answer = cache
                .get_or_fetch_unverified(&r, || provider.answer(Ok("sk\r\nX-Injected: 1")))
                .await;
            assert_eq!(answer, Err(SourceError::NotHeaderSafe));
        }
        assert_eq!(provider.asked(), 1, "remembered for the negative window");
    }

    #[tokio::test(start_paused = true)]
    async fn an_outage_rests_every_reference_of_the_session() {
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let (a, b) = (op_ref("op://v/i/a"), op_ref("op://v/i/b"));

        assert_eq!(
            cache
                .get_or_fetch_unverified(&a, || provider.answer(Err(SourceError::Unavailable)))
                .await,
            Err(SourceError::Unavailable)
        );
        // Another reference rests too, without asking.
        assert_eq!(
            cache
                .get_or_fetch_unverified(&b, || provider.answer(Ok("x")))
                .await,
            Err(SourceError::Unavailable)
        );
        assert_eq!(provider.asked(), 1);

        tokio::time::advance(ERROR_COOLDOWN + Duration::from_secs(1)).await;
        assert!(cache
            .get_or_fetch_unverified(&b, || provider.answer(Ok("x")))
            .await
            .is_ok());
        assert_eq!(provider.asked(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_limited_rate_rests_the_session_for_the_cooldown_not_the_negative_window() {
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let r = op_ref("op://v/i/f");
        assert_eq!(
            cache
                .get_or_fetch_unverified(&r, || provider.answer(Err(SourceError::RateLimited)))
                .await,
            Err(SourceError::RateLimited)
        );
        // Past the negative window it still rests, and asks nothing.
        tokio::time::advance(NEGATIVE_TTL + Duration::from_secs(1)).await;
        assert_eq!(
            cache
                .get_or_fetch_unverified(&r, || provider.answer(Ok("x")))
                .await,
            Err(SourceError::RateLimited)
        );
        assert_eq!(provider.asked(), 1);
        tokio::time::advance(ERROR_COOLDOWN - NEGATIVE_TTL).await;
        assert!(cache
            .get_or_fetch_unverified(&r, || provider.answer(Ok("x")))
            .await
            .is_ok());
        assert_eq!(provider.asked(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_value_kept_from_before_an_outage_is_still_served() {
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let (a, b) = (op_ref("op://v/i/a"), op_ref("op://v/i/b"));
        assert!(cache
            .get_or_fetch_unverified(&a, || provider.answer(Ok("kept")))
            .await
            .is_ok());
        let _ = cache
            .get_or_fetch_unverified(&b, || provider.answer(Err(SourceError::RateLimited)))
            .await;
        assert_eq!(
            cache
                .get_or_fetch_unverified(&a, || provider.answer(Ok("new")))
                .await
                .expect("kept"),
            "kept"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_forgotten_reference_is_read_again_at_once() {
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let r = op_ref("op://v/i/f");
        let _ = cache
            .get_or_fetch_unverified(&r, || provider.answer(Ok("old")))
            .await;
        cache.forget(&r);
        let value = cache
            .get_or_fetch_unverified(&r, || provider.answer(Ok("rotated")))
            .await
            .expect("a value");
        assert_eq!(value, "rotated");
        assert_eq!(provider.asked(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn concurrent_asks_for_a_cold_reference_share_one_fetch() {
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let r = op_ref("op://v/i/f");
        let slow = || async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            provider.answer(Ok("sk-one")).await
        };
        let answers = futures_util::future::join_all(
            (0..16).map(|_| cache.get_or_fetch_unverified(&r, slow)),
        )
        .await;
        assert!(answers
            .iter()
            .all(|a| a.as_ref().is_ok_and(|v| *v == "sk-one")));
        assert_eq!(provider.asked(), 1);
        assert!(cache.in_flight.is_empty(), "the turn is given back");

        // Another reference is not held up by this one, and is its own fetch.
        let other = op_ref("op://v/i/g");
        let _ = cache.get_or_fetch_unverified(&other, slow).await;
        assert_eq!(provider.asked(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn the_sweep_drops_only_what_is_past_its_window() {
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let (missing, found) = (op_ref("op://v/i/missing"), op_ref("op://v/i/found"));
        let _ = cache
            .get_or_fetch_unverified(&missing, || provider.answer(Err(SourceError::NotFound)))
            .await;
        let _ = cache
            .get_or_fetch_unverified(&found, || provider.answer(Ok("v")))
            .await;
        tokio::time::advance(NEGATIVE_TTL + Duration::from_secs(1)).await;
        cache.sweep(Instant::now());
        assert_eq!(cache.len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_value_that_fails_verification_is_dropped_without_resting() {
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let (r, other) = (op_ref("op://v/i/f"), op_ref("op://v/i/g"));
        // Read, then refused (its session changed, or could not be checked).
        assert_eq!(
            cache
                .get_or_fetch(
                    &r,
                    || provider.answer(Ok("sk-one")),
                    || async { Err(SourceError::Unavailable) }
                )
                .await,
            Err(SourceError::Unavailable)
        );
        assert_eq!(cache.len(), 0, "nothing kept");
        // The session does not rest: the next reads ask again and answer.
        for source_ref in [&r, &other] {
            assert!(cache
                .get_or_fetch_unverified(source_ref, || provider.answer(Ok("sk-one")))
                .await
                .is_ok_and(|v| v == "sk-one"));
        }
        assert_eq!(provider.asked(), 3);
    }

    /// A read that waited behind another's fetch is checked again before
    /// it takes the value that fetch kept: the source can be disconnected
    /// or connected again while it waits, and then nothing is sent.
    #[tokio::test(start_paused = true)]
    async fn a_value_kept_while_a_read_waited_is_checked_before_it_is_returned() {
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let slow = || async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            provider.answer(Ok("sk-one")).await
        };
        let checks = AtomicUsize::new(0);
        // The first read holds the turn and its session is still current.
        // The second waits for it, and its check then finds the source gone.
        let r = op_ref("op://v/i/f");
        let (first, second) = tokio::join!(
            cache.get_or_fetch_unverified(&r, slow),
            cache.get_or_fetch(&r, slow, || async {
                checks.fetch_add(1, Ordering::SeqCst);
                Err(SourceError::Unavailable)
            }),
        );
        assert!(first.is_ok_and(|v| v == "sk-one"));
        assert_eq!(second, Err(SourceError::Unavailable));
        assert_eq!(checks.load(Ordering::SeqCst), 1, "checked after the wait");
        assert_eq!(provider.asked(), 1, "the waiter asked no provider");

        // A waiter whose check passes gets the kept value.
        let other = op_ref("op://v/i/g");
        let (a, b) = tokio::join!(
            cache.get_or_fetch_unverified(&other, slow),
            cache.get_or_fetch_unverified(&other, slow),
        );
        assert!(a.is_ok_and(|v| v == "sk-one") && b.is_ok_and(|v| v == "sk-one"));
        assert_eq!(provider.asked(), 2);
    }

    /// Reads that waited on one fetch check their sessions together: each
    /// check here waits for all the others, so checks run one after
    /// another would never finish.
    #[tokio::test(start_paused = true)]
    async fn reads_that_waited_check_their_sessions_together() {
        const WAITERS: usize = 3;
        let cache = ValueCache::new(Duration::from_secs(300));
        let provider = Provider::new();
        let slow = || async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            provider.answer(Ok("sk-one")).await
        };
        let together = tokio::sync::Barrier::new(WAITERS);
        let check = || async {
            together.wait().await;
            Ok(())
        };
        let r = op_ref("op://v/i/f");
        let waited = tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(
                cache.get_or_fetch_unverified(&r, slow),
                cache.get_or_fetch(&r, slow, check),
                cache.get_or_fetch(&r, slow, check),
                cache.get_or_fetch(&r, slow, check),
            )
        })
        .await;
        let (first, a, b, c) = waited.expect("the checks ran together");
        for got in [first, a, b, c] {
            assert!(got.is_ok_and(|v| v == "sk-one"));
        }
        assert_eq!(provider.asked(), 1, "one fetch for all of them");
    }
}

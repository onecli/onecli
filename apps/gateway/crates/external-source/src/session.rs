//! One live session per vault and provider: what a provider holds in memory
//! to read a vault's source (a decrypted token, a relay client), together
//! with the values it has read ([`ValueCache`]).
//!
//! ## A session is a cache of the `external_sources` row
//!
//! Several gateway instances run over one database, and a connect or
//! disconnect lands on only one of them, so the row, not any instance's
//! memory, is the truth. Every use of a cached session first re-reads the
//! row's [`ExternalSourceGeneration`] ([`check_session`]): a deleted row means
//! the source was disconnected (drop the session, serve nothing), a changed
//! generation means it was connected again (drop it and load the new one).
//! The probe is one indexed point read. A session is never trusted on memory
//! alone, and its values go with it.
//!
//! A read can outlast that check: a Bitwarden listener waits for its person.
//! So a value a session read is sent only if the row still names that
//! session after the read ([`Sessions::read`]). A disconnect or a new
//! connection that landed meanwhile, on any instance, gets nothing from it.
//!
//! Sessions idle for [`IDLE_TIMEOUT`] are dropped by a background sweep,
//! which also drops values past their window.

use std::future::Future;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use crypto::Secret;
use dashmap::DashMap;
use db::ExternalSourceGeneration;
use sqlx::PgPool;
use tokio::time::Instant;
use tracing::{info, warn};

use crate::single_flight::SingleFlight;
use crate::value_cache::ValueCache;
use crate::{SourceError, SourceRef};

/// How often the sweep runs.
const SWEEP_INTERVAL: Duration = Duration::from_secs(60);
/// A session unused this long is dropped.
const IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// What a provider keeps per vault.
pub(crate) trait SessionState: Send + Sync + 'static {
    /// The row generation the state was loaded at. `None` for a state that
    /// has not yet observed its row (a connection in progress): it is never
    /// current.
    fn generation(&self) -> Option<ExternalSourceGeneration>;

    /// Release what the state holds once its session has left the map. Runs
    /// in the background, so it may wait for an in-flight request.
    fn close(&self) -> impl Future<Output = ()> + Send {
        async {}
    }
}

/// A provider's state for one vault, with its values.
pub(crate) struct Live<S> {
    pub(crate) state: S,
    pub(crate) values: ValueCache,
    last_used: Mutex<Instant>,
}

impl<S> Live<S> {
    fn touch(&self) {
        *self
            .last_used
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Instant::now();
    }

    fn idle_since(&self) -> Instant {
        *self
            .last_used
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

type Map<S> = DashMap<String, Arc<Live<S>>>;

/// The live sessions of one provider, by vault id.
pub(crate) struct Sessions<S: SessionState> {
    provider: &'static str,
    pool: PgPool,
    ttl: Duration,
    map: Arc<Map<S>>,
    /// One load per vault at a time, so a burst of first requests opens
    /// one session, not one each.
    loading: SingleFlight,
}

impl<S: SessionState> Sessions<S> {
    /// An empty map whose values are kept for `ttl`. Starts the sweep, which
    /// stops once the map is dropped.
    pub(crate) fn new(provider: &'static str, pool: PgPool, ttl: Duration) -> Self {
        let map: Arc<Map<S>> = Arc::new(DashMap::new());
        spawn_sweep(provider, Arc::downgrade(&map));
        Self {
            provider,
            pool,
            ttl,
            map,
            loading: SingleFlight::default(),
        }
    }

    /// The vault's session, checked against its row, or loaded by `load`
    /// when there is none (or the one there is no longer current). `None`:
    /// the vault has no connection of this provider.
    ///
    /// A database error fails the call and KEEPS the session: a blip neither
    /// serves a value it could not verify nor tears down every live session.
    pub(crate) async fn get_or_load<L, Fut>(
        &self,
        vault_id: &str,
        load: L,
    ) -> Result<Option<Arc<Live<S>>>, SourceError>
    where
        L: FnOnce() -> Fut,
        Fut: Future<Output = Result<Option<S>, SourceError>>,
    {
        // Cloned out of the map so no shard lock is held across the await.
        let cached = self.map.get(vault_id).map(|e| Arc::clone(e.value()));
        if let Some(live) = cached {
            let check = check_session(&self.pool, vault_id, self.provider, live.state.generation())
                .await
                .map_err(|e| {
                    warn!(vault_id, provider = self.provider, error = %e, "source session check failed");
                    SourceError::Unavailable
                })?;
            match check {
                SessionCheck::Current => {
                    live.touch();
                    return Ok(Some(live));
                }
                SessionCheck::Gone => {
                    self.evict(vault_id, &live);
                    info!(
                        vault_id,
                        provider = self.provider,
                        "source removed; session dropped"
                    );
                    return Ok(None);
                }
                SessionCheck::Superseded => {
                    self.evict(vault_id, &live);
                    info!(
                        vault_id,
                        provider = self.provider,
                        "source connected again; reloading"
                    );
                }
            }
        }
        let _turn = self.loading.turn(vault_id).await;
        // Another caller may have loaded it while this one waited.
        if let Some(live) = self.peek(vault_id) {
            live.touch();
            return Ok(Some(live));
        }
        let Some(state) = load().await? else {
            return Ok(None);
        };
        Ok(Some(self.install(vault_id, state)))
    }

    /// The value of `source_ref` through `live`: kept or read by `fetch`
    /// ([`ValueCache::get_or_fetch`]). A value read is returned only if the
    /// row still carries `live`'s generation once the read ends, so what a
    /// disconnected or replaced session read is never sent.
    pub(crate) async fn read<F, Fut>(
        &self,
        vault_id: &str,
        live: &Live<S>,
        source_ref: &SourceRef,
        fetch: F,
    ) -> Result<Secret, SourceError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Secret, SourceError>>,
    {
        // Checked as a step of its own, so a refusal is not taken for the
        // provider failing: nothing is kept and the session does not rest.
        let verify = || async {
            match check_session(&self.pool, vault_id, self.provider, live.state.generation()).await
            {
                Ok(SessionCheck::Current) => Ok(()),
                Ok(SessionCheck::Gone | SessionCheck::Superseded) => {
                    info!(
                        vault_id,
                        provider = self.provider,
                        "source changed during a read; value not sent"
                    );
                    Err(SourceError::Unavailable)
                }
                Err(e) => {
                    warn!(vault_id, provider = self.provider, error = %e, "source session check failed");
                    Err(SourceError::Unavailable)
                }
            }
        };
        live.values.get_or_fetch(source_ref, fetch, verify).await
    }

    /// Make `state` the vault's session, closing the one it replaces.
    pub(crate) fn install(&self, vault_id: &str, state: S) -> Arc<Live<S>> {
        let live = Arc::new(Live {
            state,
            values: ValueCache::new(self.ttl),
            last_used: Mutex::new(Instant::now()),
        });
        if let Some(old) = self.map.insert(vault_id.to_string(), Arc::clone(&live)) {
            close_in_background(old);
        }
        live
    }

    /// The vault's session as this instance holds it, without asking the
    /// row. Only for dropping something from it.
    pub(crate) fn peek(&self, vault_id: &str) -> Option<Arc<Live<S>>> {
        self.map.get(vault_id).map(|e| Arc::clone(e.value()))
    }

    /// Drop the vault's session, whichever it is.
    pub(crate) fn remove(&self, vault_id: &str) {
        if let Some((_, old)) = self.map.remove(vault_id) {
            close_in_background(old);
        }
    }

    /// Drop `live` from the map, only if it is still the one there, so a
    /// concurrent reload's fresh session is never removed in its place.
    pub(crate) fn evict(&self, vault_id: &str, live: &Arc<Live<S>>) {
        if let Some((_, old)) = self
            .map
            .remove_if(vault_id, |_, current| Arc::ptr_eq(current, live))
        {
            close_in_background(old);
        }
    }

    #[cfg(test)]
    pub(crate) fn holds(&self, vault_id: &str) -> bool {
        self.map.contains_key(vault_id)
    }
}

fn close_in_background<S: SessionState>(live: Arc<Live<S>>) {
    tokio::spawn(async move { live.state.close().await });
}

fn spawn_sweep<S: SessionState>(provider: &'static str, map: Weak<Map<S>>) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(SWEEP_INTERVAL);
        loop {
            interval.tick().await;
            let Some(map) = map.upgrade() else { return };
            sweep(provider, &map, Instant::now());
        }
    });
}

fn sweep<S: SessionState>(provider: &'static str, map: &Map<S>, now: Instant) {
    let idle: Vec<(String, Arc<Live<S>>)> = map
        .iter()
        .filter_map(|entry| {
            entry.value().values.sweep(now);
            (now.duration_since(entry.value().idle_since()) > IDLE_TIMEOUT)
                .then(|| (entry.key().clone(), Arc::clone(entry.value())))
        })
        .collect();
    for (vault_id, live) in idle {
        if let Some((_, old)) = map.remove_if(&vault_id, |_, current| Arc::ptr_eq(current, &live)) {
            close_in_background(old);
            info!(vault_id = %vault_id, provider, "idle source session dropped");
        }
    }
}

// ── Freshness against the row ───────────────────────────────────────────

/// What the row says about a cached session.
#[derive(Debug, PartialEq, Eq)]
#[must_use = "a session check that is ignored revokes nothing"]
pub(crate) enum SessionCheck {
    /// The row still carries the generation the session was loaded at.
    Current,
    /// The row was rewritten since (connected again, possibly on another
    /// instance), or the session never saw the row it now has.
    Superseded,
    /// The row is gone (a disconnect, possibly on another instance).
    Gone,
}

/// Classify a cached session against the row's current generation.
pub(crate) fn classify_session(
    cached: Option<ExternalSourceGeneration>,
    current: Option<ExternalSourceGeneration>,
) -> SessionCheck {
    match current {
        None => SessionCheck::Gone,
        Some(current) if Some(current) == cached => SessionCheck::Current,
        Some(_) => SessionCheck::Superseded,
    }
}

/// Re-read the row and classify a cached session against it.
///
/// # Errors
///
/// The database error when the row cannot be read. It is never guessed at.
pub(crate) async fn check_session(
    pool: &PgPool,
    vault_id: &str,
    provider: &str,
    cached: Option<ExternalSourceGeneration>,
) -> anyhow::Result<SessionCheck> {
    let current = db::find_external_source_generation(pool, vault_id, provider).await?;
    Ok(classify_session(cached, current))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    const G1: ExternalSourceGeneration = ExternalSourceGeneration(41);
    const G2: ExternalSourceGeneration = ExternalSourceGeneration(42);

    #[test]
    fn a_session_is_current_only_while_the_row_carries_its_generation() {
        assert_eq!(classify_session(Some(G1), Some(G1)), SessionCheck::Current);
        assert_eq!(
            classify_session(Some(G1), Some(G2)),
            SessionCheck::Superseded
        );
        assert_eq!(classify_session(Some(G1), None), SessionCheck::Gone);
    }

    #[test]
    fn a_session_that_never_saw_its_row_is_never_current() {
        assert_eq!(classify_session(None, Some(G1)), SessionCheck::Superseded);
        assert_eq!(classify_session(None, None), SessionCheck::Gone);
    }

    /// A state that counts how often it was closed.
    struct Counted(Arc<AtomicUsize>);

    impl SessionState for Counted {
        fn generation(&self) -> Option<ExternalSourceGeneration> {
            Some(G1)
        }
        async fn close(&self) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn lazy_pool() -> PgPool {
        // Nothing is read from it here: it never connects.
        sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused@127.0.0.1:1/unused")
            .expect("a lazy pool")
    }

    #[tokio::test(start_paused = true)]
    async fn a_burst_of_first_uses_loads_the_vault_once() {
        let closed = Arc::new(AtomicUsize::new(0));
        let loads = AtomicUsize::new(0);
        let sessions = Sessions::new("test", lazy_pool(), Duration::from_secs(1));
        let load = || async {
            loads.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok(Some(Counted(Arc::clone(&closed))))
        };
        let got =
            futures_util::future::join_all((0..10).map(|_| sessions.get_or_load("v1", load))).await;
        assert_eq!(loads.load(Ordering::SeqCst), 1);
        let first = got[0].as_ref().expect("ok").as_ref().expect("a session");
        assert!(got
            .iter()
            .all(|g| Arc::ptr_eq(g.as_ref().unwrap().as_ref().unwrap(), first)));
        tokio::task::yield_now().await;
        assert_eq!(
            closed.load(Ordering::SeqCst),
            0,
            "nothing opened to be thrown away"
        );
        assert!(sessions.loading.is_empty());
    }

    #[tokio::test]
    async fn evict_removes_only_the_session_it_names() {
        let closed = Arc::new(AtomicUsize::new(0));
        let sessions = Sessions::new("test", lazy_pool(), Duration::from_secs(1));
        let old = sessions.install("v1", Counted(Arc::clone(&closed)));
        let fresh = sessions.install("v1", Counted(Arc::clone(&closed)));

        // A late evict of the replaced session leaves the fresh one.
        sessions.evict("v1", &old);
        assert!(Arc::ptr_eq(&sessions.peek("v1").expect("fresh"), &fresh));

        sessions.evict("v1", &fresh);
        assert!(!sessions.holds("v1"));
        tokio::task::yield_now().await;
        tokio::task::yield_now().await;
        // Closed once by the replace and once by the evict, never twice.
        assert_eq!(closed.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn the_sweep_drops_idle_sessions_only() {
        let closed = Arc::new(AtomicUsize::new(0));
        let sessions = Sessions::new("test", lazy_pool(), Duration::from_secs(1));
        sessions.install("idle", Counted(Arc::clone(&closed)));
        tokio::time::advance(IDLE_TIMEOUT).await;
        sessions.install("busy", Counted(Arc::clone(&closed)));
        tokio::time::advance(Duration::from_secs(1)).await;

        sweep("test", &sessions.map, Instant::now());
        assert!(!sessions.holds("idle"));
        assert!(sessions.holds("busy"));
    }
}

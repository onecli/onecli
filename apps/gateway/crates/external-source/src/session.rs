//! One live session per vault and provider: what a provider holds in memory
//! to read a vault's source (a decrypted token, a sign-in), together
//! with the values it has read ([`ValueCache`]).
//!
//! ## A session is a cache of the `external_sources` row
//!
//! Several gateway instances run over one database, and a connect or
//! disconnect lands on only one of them, so the row, not any instance's
//! memory, is the truth. Every use of a cached session first re-reads the
//! row's [`ExternalSourceGeneration`] ([`check_session`]): a deleted row means
//! the source was disconnected (drop the session, serve nothing), a changed
//! generation means the row was written again (load it). The probe is one
//! indexed point read. A session is never trusted on memory alone, and its
//! values go with it.
//!
//! A row is written again for two reasons. Someone connected the source
//! again: the session is replaced. Or the re-encrypt pass sealed the same
//! credential under a new key: the session is kept with what it holds
//! ([`SessionState::same_connection`]), so a pass over every row does not
//! make every vault sign in to its provider at once.
//!
//! A read can outlast that check: a provider may take seconds to answer.
//! So a value a session read is sent only if that session is still the
//! vault's after the read ([`Sessions::read`]). A disconnect or a new
//! connection that landed meanwhile, on any instance, gets nothing from it.
//!
//! Sessions idle for [`IDLE_TIMEOUT`] are dropped by a background sweep,
//! which also drops values past their window.

use std::future::Future;
use std::sync::atomic::{AtomicI64, Ordering};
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
    /// Whether `other`, just read from the row, is the connection this
    /// state holds: the same credential, used at the same place.
    fn same_connection(&self, other: &Self) -> bool;
}

/// A provider's state for one vault, with its values.
pub(crate) struct Live<S> {
    pub(crate) state: S,
    pub(crate) values: ValueCache,
    /// The row generation the state was last found current at.
    generation: AtomicI64,
    last_used: Mutex<Instant>,
}

impl<S> Live<S> {
    fn generation(&self) -> ExternalSourceGeneration {
        ExternalSourceGeneration(self.generation.load(Ordering::Acquire))
    }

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
    /// (the state and the generation its row was read at) when there is
    /// none or the row was written again. `None`: the vault has no
    /// connection of this provider.
    ///
    /// A database error fails the check and KEEPS the session: a blip
    /// neither serves a value it could not verify nor tears down every live
    /// session.
    pub(crate) async fn get_or_load<L, Fut>(
        &self,
        vault_id: &str,
        load: L,
    ) -> Result<Option<Arc<Live<S>>>, SourceError>
    where
        L: FnOnce() -> Fut,
        Fut: Future<Output = Result<Option<(S, ExternalSourceGeneration)>, SourceError>>,
    {
        let mut superseded = None;
        if let Some(live) = self.peek(vault_id) {
            let seen = live.generation();
            match self.check(vault_id, seen).await? {
                SessionCheck::Current => {
                    live.touch();
                    return Ok(Some(live));
                }
                SessionCheck::Gone => {
                    self.evict_removed(vault_id, &live);
                    return Ok(None);
                }
                SessionCheck::Superseded => superseded = Some(seen),
            }
        }
        let _turn = self.loading.turn(vault_id).await;
        let held = self.peek(vault_id);
        // Another caller may have loaded it while this one waited.
        if let Some(live) = held
            .as_ref()
            .filter(|live| Some(live.generation()) != superseded)
        {
            live.touch();
            return Ok(Some(Arc::clone(live)));
        }
        let loaded = load().await;
        if let Some(live) = held {
            // A session at rest holds nothing worth keeping, and connecting
            // again is how a person ends the rest.
            if let Ok(Some((state, generation))) = &loaded {
                if live.state.same_connection(state)
                    && live.values.resting(Instant::now()).is_none()
                {
                    // Opening the credential takes a while. The source may
                    // have been disconnected since `load` read its row, and
                    // [`Self::read`] sends a value on this answer.
                    match self.check(vault_id, *generation).await? {
                        SessionCheck::Current => {
                            live.generation.store(generation.0, Ordering::Release);
                            live.touch();
                            return Ok(Some(live));
                        }
                        SessionCheck::Gone => {
                            self.evict_removed(vault_id, &live);
                            return Ok(None);
                        }
                        SessionCheck::Superseded => {}
                    }
                }
            }
            self.evict(vault_id, &live);
            info!(
                vault_id,
                provider = self.provider,
                "source connected again; session replaced"
            );
        }
        Ok(loaded?.map(|(state, generation)| self.install(vault_id, state, generation)))
    }

    /// The value of `source_ref` through `live`: kept or read by `fetch`
    /// ([`ValueCache::get_or_fetch`]). A value read is returned only if
    /// `live` is still the vault's session once the read ends, so what a
    /// disconnected or replaced session read is never sent. `load` is
    /// [`Self::get_or_load`]'s, for a row written again meanwhile.
    pub(crate) async fn read<L, LFut, F, Fut>(
        &self,
        vault_id: &str,
        live: &Arc<Live<S>>,
        source_ref: &SourceRef,
        load: L,
        fetch: F,
    ) -> Result<Secret, SourceError>
    where
        L: FnOnce() -> LFut,
        LFut: Future<Output = Result<Option<(S, ExternalSourceGeneration)>, SourceError>>,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Secret, SourceError>>,
    {
        // Checked as a step of its own, so a refusal is not taken for the
        // provider failing: nothing is kept and the session does not rest.
        let verify = || async {
            match self.get_or_load(vault_id, load).await {
                Ok(Some(now)) if Arc::ptr_eq(&now, live) => Ok(()),
                _ => {
                    info!(
                        vault_id,
                        provider = self.provider,
                        "source changed during a read; value not sent"
                    );
                    Err(SourceError::Unavailable)
                }
            }
        };
        live.values.get_or_fetch(source_ref, fetch, verify).await
    }

    /// Make `state`, read from the row at `generation`, the vault's session.
    pub(crate) fn install(
        &self,
        vault_id: &str,
        state: S,
        generation: ExternalSourceGeneration,
    ) -> Arc<Live<S>> {
        let live = Arc::new(Live {
            state,
            values: ValueCache::new(self.ttl),
            generation: AtomicI64::new(generation.0),
            last_used: Mutex::new(Instant::now()),
        });
        self.map.insert(vault_id.to_string(), Arc::clone(&live));
        live
    }

    /// The vault's session as this instance holds it, without asking the
    /// row.
    pub(crate) fn peek(&self, vault_id: &str) -> Option<Arc<Live<S>>> {
        self.map.get(vault_id).map(|e| Arc::clone(e.value()))
    }

    /// Drop the vault's session, whichever it is.
    pub(crate) fn remove(&self, vault_id: &str) {
        self.map.remove(vault_id);
    }

    /// What the vault's row says about a session of generation `seen`.
    async fn check(
        &self,
        vault_id: &str,
        seen: ExternalSourceGeneration,
    ) -> Result<SessionCheck, SourceError> {
        check_session(&self.pool, vault_id, self.provider, seen)
            .await
            .map_err(|e| {
                warn!(vault_id, provider = self.provider, error = %e, "source session check failed");
                SourceError::Unavailable
            })
    }

    /// Drop `live`, whose row is gone.
    fn evict_removed(&self, vault_id: &str, live: &Arc<Live<S>>) {
        self.evict(vault_id, live);
        info!(
            vault_id,
            provider = self.provider,
            "source removed; session dropped"
        );
    }

    /// Drop `live` from the map, only if it is still the one there, so a
    /// concurrent reload's fresh session is never removed in its place.
    fn evict(&self, vault_id: &str, live: &Arc<Live<S>>) {
        self.map
            .remove_if(vault_id, |_, current| Arc::ptr_eq(current, live));
    }

    #[cfg(test)]
    pub(crate) fn holds(&self, vault_id: &str) -> bool {
        self.map.contains_key(vault_id)
    }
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
        if map
            .remove_if(&vault_id, |_, current| Arc::ptr_eq(current, &live))
            .is_some()
        {
            info!(vault_id = %vault_id, provider, "idle source session dropped");
        }
    }
}

// ── Freshness against the row ───────────────────────────────────────────

/// What the row says about a cached session.
#[derive(Debug, PartialEq, Eq)]
#[must_use = "a session check that is ignored revokes nothing"]
enum SessionCheck {
    /// The row still carries the session's generation.
    Current,
    /// The row was written again since, possibly by another instance: a new
    /// connection, or the same one sealed under a new key.
    Superseded,
    /// The row is gone (a disconnect, possibly on another instance).
    Gone,
}

/// Classify a cached session against the row's current generation.
fn classify_session(
    cached: ExternalSourceGeneration,
    current: Option<ExternalSourceGeneration>,
) -> SessionCheck {
    match current {
        None => SessionCheck::Gone,
        Some(current) if current == cached => SessionCheck::Current,
        Some(_) => SessionCheck::Superseded,
    }
}

/// Re-read the row and classify a cached session against it.
///
/// # Errors
///
/// The database error when the row cannot be read. It is never guessed at.
async fn check_session(
    pool: &PgPool,
    vault_id: &str,
    provider: &str,
    cached: ExternalSourceGeneration,
) -> anyhow::Result<SessionCheck> {
    let current = db::find_external_source_generation(pool, vault_id, provider).await?;
    Ok(classify_session(cached, current))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use super::*;

    const G1: ExternalSourceGeneration = ExternalSourceGeneration(41);
    const G2: ExternalSourceGeneration = ExternalSourceGeneration(42);

    #[test]
    fn a_session_is_current_only_while_the_row_carries_its_generation() {
        assert_eq!(classify_session(G1, Some(G1)), SessionCheck::Current);
        assert_eq!(classify_session(G1, Some(G2)), SessionCheck::Superseded);
        assert_eq!(classify_session(G1, None), SessionCheck::Gone);
    }

    /// A state that is only the name of its credential.
    struct Named(&'static str);

    impl SessionState for Named {
        fn same_connection(&self, other: &Self) -> bool {
            self.0 == other.0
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
        let loads = AtomicUsize::new(0);
        let sessions = Sessions::new("test", lazy_pool(), Duration::from_secs(1));
        let load = || async {
            loads.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok(Some((Named("one"), G1)))
        };
        let got =
            futures_util::future::join_all((0..10).map(|_| sessions.get_or_load("v1", load))).await;
        assert_eq!(loads.load(Ordering::SeqCst), 1);
        let first = got[0].as_ref().expect("ok").as_ref().expect("a session");
        assert!(got
            .iter()
            .all(|g| Arc::ptr_eq(g.as_ref().unwrap().as_ref().unwrap(), first)));
        assert!(sessions.loading.is_empty());
    }

    #[tokio::test]
    async fn evict_removes_only_the_session_it_names() {
        let sessions = Sessions::new("test", lazy_pool(), Duration::from_secs(1));
        let old = sessions.install("v1", Named("old"), G1);
        let fresh = sessions.install("v1", Named("fresh"), G2);

        // A late evict of the replaced session leaves the fresh one.
        sessions.evict("v1", &old);
        assert!(Arc::ptr_eq(&sessions.peek("v1").expect("fresh"), &fresh));

        sessions.evict("v1", &fresh);
        assert!(!sessions.holds("v1"));
    }

    #[tokio::test(start_paused = true)]
    async fn the_sweep_drops_idle_sessions_only() {
        let sessions = Sessions::new("test", lazy_pool(), Duration::from_secs(1));
        sessions.install("idle", Named("one"), G1);
        tokio::time::advance(IDLE_TIMEOUT).await;
        sessions.install("busy", Named("two"), G1);
        tokio::time::advance(Duration::from_secs(1)).await;

        sweep("test", &sessions.map, Instant::now());
        assert!(!sessions.holds("idle"));
        assert!(sessions.holds("busy"));
    }

    // ── A row written again, over a real Postgres ───────────────────────

    use crate::test_support::{seed_workspace, test_pool};

    /// Write the vault's row, and answer its new generation.
    async fn write_row(pool: &PgPool, vault: &str) -> ExternalSourceGeneration {
        let (_, row_id) = db::find_external_source_owner(pool, vault, "test")
            .await
            .expect("owner")
            .expect("vault");
        db::upsert_external_source(pool, &row_id, vault, "test", "paired", None)
            .await
            .expect("upsert")
    }

    #[tokio::test]
    async fn a_row_sealed_again_keeps_the_session_and_a_new_connection_replaces_it() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vses1").await;
        let sessions = Sessions::new("test", pool.clone(), Duration::from_secs(60));
        let get = |name: &'static str, generation| {
            sessions.get_or_load(&vault, move || async move {
                Ok(Some((Named(name), generation)))
            })
        };
        let first = write_row(&pool, &vault).await;
        let live = get("one", first).await.expect("ok").expect("a session");

        // The same credential in a row written again.
        let again = write_row(&pool, &vault).await;
        assert_ne!(first, again);
        let kept = get("one", again).await.expect("ok").expect("a session");
        assert!(Arc::ptr_eq(&live, &kept));
        assert_eq!(kept.generation(), again);

        // A session at rest is not kept: connecting again ends the rest.
        kept.values.rest(SourceError::Rejected, Instant::now());
        let rested = write_row(&pool, &vault).await;
        let fresh = get("one", rested).await.expect("ok").expect("a session");
        assert!(!Arc::ptr_eq(&kept, &fresh));
        assert_eq!(fresh.values.resting(Instant::now()), None);

        // Another credential.
        let other = write_row(&pool, &vault).await;
        let replaced = get("two", other).await.expect("ok").expect("a session");
        assert!(!Arc::ptr_eq(&fresh, &replaced));

        // A row that cannot be read leaves no session of the old one.
        write_row(&pool, &vault).await;
        let failed = sessions
            .get_or_load(&vault, || async { Err(SourceError::Rejected) })
            .await;
        assert_eq!(failed.err(), Some(SourceError::Rejected));
        assert!(!sessions.holds(&vault));
    }

    #[tokio::test]
    async fn a_value_is_sent_only_while_its_session_is_the_vaults() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vses2").await;
        let sessions = Sessions::new("test", pool.clone(), Duration::from_secs(60));
        let source_ref = |field: &str| {
            crate::onepassword::parse_ref(&format!("op://v/i/{field}")).expect("a reference")
        };
        let generation = write_row(&pool, &vault).await;
        let live = sessions.install(&vault, Named("one"), generation);
        // Read a value while the row is written again, now holding `name`.
        let read_while_written = |field: &'static str, name: &'static str| {
            let (pool, vault, sessions, live) = (&pool, &vault, &sessions, &live);
            async move {
                sessions
                    .read(
                        vault,
                        live,
                        &source_ref(field),
                        || async {
                            let now = db::find_external_source_generation(pool, vault, "test")
                                .await
                                .expect("read")
                                .expect("a row");
                            Ok(Some((Named(name), now)))
                        },
                        || async {
                            write_row(pool, vault).await;
                            Ok(Secret::new("value"))
                        },
                    )
                    .await
            }
        };

        assert_eq!(
            read_while_written("sealed-again", "one")
                .await
                .expect("value"),
            "value",
            "the same connection sealed under a new key fails no read"
        );
        assert_eq!(
            read_while_written("connected-again", "two").await.err(),
            Some(SourceError::Unavailable),
            "another connection gets nothing from the old one"
        );
    }

    #[tokio::test]
    async fn a_disconnect_while_a_row_sealed_again_loads_sends_nothing() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vses3").await;
        let sessions = Sessions::new("test", pool.clone(), Duration::from_secs(60));
        let source_ref = crate::onepassword::parse_ref("op://v/i/f").expect("a reference");
        let live = sessions.install(&vault, Named("one"), write_row(&pool, &vault).await);

        let sealed_again = write_row(&pool, &vault).await;
        let sent = sessions
            .read(
                &vault,
                &live,
                &source_ref,
                || async {
                    // The row was read, and goes while its credential opens.
                    db::delete_external_source(&pool, &vault, "test")
                        .await
                        .expect("disconnect");
                    Ok(Some((Named("one"), sealed_again)))
                },
                || async { Ok(Secret::new("value")) },
            )
            .await;
        assert_eq!(sent.err(), Some(SourceError::Unavailable));
        assert!(!sessions.holds(&vault));
    }
}

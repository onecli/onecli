//! 1Password external source.
//!
//! Owns the connection — the encrypted Service-Account token stored in
//! `vault_connection` — plus the per-workspace session and a small resolve cache.
//! 1Password is **not** a hostname-matched vault racer like Bitwarden; it is a
//! *value source* for explicit secrets. A secret with `value_source =
//! "onepassword"` carries an `op://vault/item/field` reference that the
//! `PolicyEngine` (`context`) resolves here at request time
//! (instead of decrypting a stored `encrypted_value`).
//!
//! The actual 1Password SDK work (validate token, resolve `op://`, browse
//! vaults/items/fields for the picker) is delegated to the Node "1Password SDK
//! service" via [`super::onepassword_api`]; the gateway never runs the `op` CLI.
//!
//! A cached session is re-checked against its `external_sources` row on every
//! use (see the crate docs), so a disconnect or re-pair made through any
//! gateway instance retires the token everywhere on the next request.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use async_trait::async_trait;
use dashmap::DashMap;
use db::ExternalSourceGeneration;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use tracing::{info, warn};

use super::onepassword_api::{self, OpError};
use super::{
    check_session, ExternalSourceCredential, ExternalSourceError, ExternalSourceProvider,
    PairResult, ProviderStatus, SessionCheck,
};
use crypto::{owners, CryptoService};

const PROVIDER: &str = "onepassword";
const RESOLVE_CACHE_TTL: Duration = Duration::from_secs(60);
const NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(30);
const ERROR_COOLDOWN: Duration = Duration::from_secs(60);
/// How long a successful `status` connectivity check is trusted before re-checking.
const STATUS_OK_TTL: Duration = Duration::from_secs(30);
const EVICTION_INTERVAL: Duration = Duration::from_secs(300);
const SESSION_IDLE_TIMEOUT: Duration = Duration::from_secs(1800);

// ── Config & session types ──────────────────────────────────────────────

/// Persisted in `vault_connection.connection_data`. Rows written before the
/// value-source refactor also carry a `mappings` key; serde ignores it.
///
/// Deliberately no `Debug`/`Clone`: the struct carries only a credential (the
/// encrypted SA token), so it must not be `{:?}`-logged or cloned around.
#[derive(Serialize, Deserialize)]
pub struct OnePasswordConfig {
    pub encrypted_service_account_token: String,
}

/// A cached `op://` resolution. `value: None` is a negative cache entry (the
/// reference resolved to nothing / failed) held for a shorter TTL.
struct CachedRef {
    value: Option<String>,
    expires_at: Instant,
}

struct OnePasswordSession {
    decrypted_sa_token: crypto::Secret,
    /// The row generation this session was loaded at: the session is valid
    /// only while the row still carries it.
    generation: ExternalSourceGeneration,
    /// `op://vault/item/field` → resolved value, with positive/negative TTLs.
    ref_cache: DashMap<String, CachedRef>,
    last_used: Mutex<Instant>,
    last_error: Mutex<Option<String>>,
    error_until: Mutex<Option<Instant>>,
    /// Timestamp of the last successful connectivity check (positive `status` cache).
    last_ok: Mutex<Option<Instant>>,
}

impl OnePasswordSession {
    /// Drop resolved values past their TTL, so a plaintext value does not
    /// stay in memory after its last use just because the session is busy.
    fn drop_expired(&self, now: Instant) {
        self.ref_cache.retain(|_, c| c.expires_at > now);
    }

    /// Whether the session is still within its post-error cooldown window (set
    /// when a `Transient` 1Password failure was last seen).
    fn in_error_cooldown(&self) -> bool {
        self.error_until
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some_and(|t| Instant::now() < t)
    }
}

pub struct OnePasswordSourceProvider {
    pool: PgPool,
    crypto: Arc<CryptoService>,
    sessions: Arc<DashMap<String, Arc<OnePasswordSession>>>,
}

// ── Constructor with idle-session eviction ──────────────────────────────

impl OnePasswordSourceProvider {
    pub fn new(pool: PgPool, crypto: Arc<CryptoService>) -> Self {
        let sessions: Arc<DashMap<String, Arc<OnePasswordSession>>> = Arc::new(DashMap::new());

        let sessions_clone = Arc::clone(&sessions);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(EVICTION_INTERVAL).await;
                let now = Instant::now();
                let mut to_evict = Vec::new();
                for entry in sessions_clone.iter() {
                    entry.value().drop_expired(now);
                    let last = *entry
                        .value()
                        .last_used
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if last.elapsed() > SESSION_IDLE_TIMEOUT {
                        to_evict.push(entry.key().clone());
                    }
                }
                for key in to_evict {
                    if let Some((_, session)) = sessions_clone.remove(&key) {
                        session.ref_cache.clear();
                        info!(workspace_id = %key, "evicted idle 1Password session");
                    }
                }
            }
        });

        Self {
            pool,
            crypto,
            sessions,
        }
    }

    /// Load the workspace's session, or `None` if it is not paired.
    ///
    /// A cached session is served only after its row confirms it: gone means
    /// disconnected (drop it, return `None`), a new generation means re-paired
    /// (drop it and load the new token). A database error fails the call and
    /// keeps the session — a credential is never served unverified.
    /// Decrypts the SA token into memory (held for resolution).
    async fn load_session(
        &self,
        workspace_id: &str,
    ) -> Result<Option<Arc<OnePasswordSession>>, ExternalSourceError> {
        // Clone out of the map so no shard lock is held across the await.
        let cached = self
            .sessions
            .get(workspace_id)
            .map(|entry| Arc::clone(entry.value()));
        if let Some(session) = cached {
            let check = check_session(&self.pool, workspace_id, PROVIDER, Some(session.generation))
                .await
                .map_err(|e| {
                    warn!(workspace_id, error = %e, "1Password: session check failed");
                    ExternalSourceError::Internal("failed to verify vault connection".into())
                })?;
            match check {
                SessionCheck::Current => {
                    *session
                        .last_used
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) = Instant::now();
                    return Ok(Some(session));
                }
                SessionCheck::Gone => {
                    self.evict(workspace_id, &session);
                    info!(
                        workspace_id,
                        "1Password: connection removed; session dropped"
                    );
                    return Ok(None);
                }
                SessionCheck::Superseded => {
                    self.evict(workspace_id, &session);
                    info!(
                        workspace_id,
                        "1Password: connection re-paired; reloading session"
                    );
                }
            }
        }

        let row = match db::find_external_source(&self.pool, workspace_id, PROVIDER).await {
            Ok(Some(row)) => row,
            Ok(None) => return Ok(None),
            Err(e) => {
                return Err(ExternalSourceError::Internal(format!(
                    "failed to load vault connection: {e}"
                )))
            }
        };

        let connection_data = row.connection_data.ok_or_else(|| {
            ExternalSourceError::Internal("vault connection has no connection_data".into())
        })?;
        let config: OnePasswordConfig = serde_json::from_value(connection_data).map_err(|e| {
            ExternalSourceError::Internal(format!("malformed connection_data: {e}"))
        })?;

        let owner = owners::EXTERNAL_SOURCE_ONEPASSWORD_TOKEN.owner(&row.organization_id, &row.id);
        let sa_token = self
            .crypto
            .decrypt(&config.encrypted_service_account_token, &owner)
            .await
            .map_err(|e| {
                warn!(workspace_id, "failed to decrypt service account token: {e}");
                ExternalSourceError::Internal("token decryption failed; re-pair to fix".into())
            })?;

        let session = Arc::new(OnePasswordSession {
            decrypted_sa_token: sa_token,
            generation: row.generation,
            ref_cache: DashMap::new(),
            last_used: Mutex::new(Instant::now()),
            last_error: Mutex::new(None),
            error_until: Mutex::new(None),
            last_ok: Mutex::new(None),
        });
        self.sessions
            .insert(workspace_id.to_string(), Arc::clone(&session));
        Ok(Some(session))
    }

    /// Drop `session` from the map — only if it is still the one there, so a
    /// concurrent reload's fresh session is never removed in its place — and
    /// release its resolved values.
    fn evict(&self, workspace_id: &str, session: &Arc<OnePasswordSession>) {
        self.sessions
            .remove_if(workspace_id, |_, current| Arc::ptr_eq(current, session));
        session.ref_cache.clear();
    }

    // ── Value-source resolution (the secret-injection path) ──────────────

    /// Resolve an `op://vault/item/field` reference to its secret value for a
    /// workspace's 1Password connection. Cached by `op_ref` with the same TTL /
    /// cooldown as before. Errors classify so the caller can skip the secret the
    /// same way it skips one whose stored value fails to decrypt.
    ///
    /// There is one 1Password connection per workspace, so the reference resolves
    /// via that workspace's connection (the `workspace_id` session).
    pub async fn resolve_ref(
        &self,
        workspace_id: &str,
        op_ref: &str,
    ) -> Result<String, ExternalSourceError> {
        let session = self
            .load_session(workspace_id)
            .await?
            .ok_or_else(|| ExternalSourceError::NotFound("1Password is not connected".into()))?;

        if let Some(cached) = session.ref_cache.get(op_ref) {
            if cached.expires_at > Instant::now() {
                return cached.value.clone().ok_or_else(|| {
                    ExternalSourceError::BadRequest(format!("cannot resolve {op_ref}"))
                });
            }
            drop(cached);
            session.ref_cache.remove(op_ref);
        }

        if session.in_error_cooldown() {
            return Err(ExternalSourceError::Internal(
                "1Password temporarily unavailable (cooldown)".into(),
            ));
        }

        match onepassword_api::resolve(session.decrypted_sa_token.expose(), op_ref).await {
            Ok(value) if !value.is_empty() => {
                *session
                    .last_error
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
                session.ref_cache.insert(
                    op_ref.to_string(),
                    CachedRef {
                        value: Some(value.clone()),
                        expires_at: Instant::now() + RESOLVE_CACHE_TTL,
                    },
                );
                Ok(value)
            }
            Ok(_) => {
                self.cache_negative(&session, op_ref);
                Err(ExternalSourceError::BadRequest(format!(
                    "{op_ref} resolved to an empty value"
                )))
            }
            Err(OpError::NotFound(msg)) | Err(OpError::BadRequest(msg)) => {
                self.cache_negative(&session, op_ref);
                Err(ExternalSourceError::BadRequest(msg))
            }
            Err(OpError::Transient(msg)) => {
                *session
                    .last_error
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(msg.clone());
                *session
                    .error_until
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) =
                    Some(Instant::now() + ERROR_COOLDOWN);
                Err(ExternalSourceError::Internal(msg))
            }
        }
    }

    fn cache_negative(&self, session: &OnePasswordSession, op_ref: &str) {
        session.ref_cache.insert(
            op_ref.to_string(),
            CachedRef {
                value: None,
                expires_at: Instant::now() + NEGATIVE_CACHE_TTL,
            },
        );
    }

    // ── Picker passthroughs (browse vaults → items → fields) ─────────────
    // The browser never sees the SA token or field values — it gets only the
    // labels/types the Node service returns.

    pub async fn list_vaults(
        &self,
        workspace_id: &str,
    ) -> Result<serde_json::Value, ExternalSourceError> {
        let session = self.picker_session(workspace_id).await?;
        onepassword_api::list_vaults(session.decrypted_sa_token.expose())
            .await
            .map_err(op_err_to_external_source)
    }

    pub async fn list_items(
        &self,
        workspace_id: &str,
        vault_id: &str,
    ) -> Result<serde_json::Value, ExternalSourceError> {
        let session = self.picker_session(workspace_id).await?;
        onepassword_api::list_items(session.decrypted_sa_token.expose(), vault_id)
            .await
            .map_err(op_err_to_external_source)
    }

    pub async fn list_fields(
        &self,
        workspace_id: &str,
        vault_id: &str,
        item_id: &str,
    ) -> Result<serde_json::Value, ExternalSourceError> {
        let session = self.picker_session(workspace_id).await?;
        onepassword_api::list_fields(session.decrypted_sa_token.expose(), vault_id, item_id)
            .await
            .map_err(op_err_to_external_source)
    }

    /// Load a connected session for picker calls, or 404 if not paired. Returns
    /// the session so callers borrow the SA token instead of cloning it.
    async fn picker_session(
        &self,
        workspace_id: &str,
    ) -> Result<Arc<OnePasswordSession>, ExternalSourceError> {
        self.load_session(workspace_id)
            .await?
            .ok_or_else(|| ExternalSourceError::NotFound("1Password is not connected".into()))
    }
}

// ── ExternalSourceProvider implementation ─────────────────────────────────────────

#[async_trait]
impl ExternalSourceProvider for OnePasswordSourceProvider {
    fn provider_name(&self) -> &'static str {
        PROVIDER
    }

    async fn pair(&self, workspace_id: &str, params: &serde_json::Value) -> Result<PairResult> {
        let token = params
            .get("service_account_token")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("missing service_account_token"))?;

        // Validate the token via the Node SDK service before persisting it.
        onepassword_api::validate(token)
            .await
            .map_err(|e| anyhow!("token validation failed: {e}"))?;

        let (org_id, row_id) = db::find_external_source_owner(&self.pool, workspace_id, PROVIDER)
            .await?
            .ok_or_else(|| anyhow!("vault not found"))?;
        let encrypted = self
            .crypto
            .encrypt(
                token,
                &owners::EXTERNAL_SOURCE_ONEPASSWORD_TOKEN.owner(&org_id, &row_id),
            )
            .await
            .map_err(|e| anyhow!("encryption failed: {e}"))?;

        let config = OnePasswordConfig {
            encrypted_service_account_token: encrypted,
        };
        let cd = serde_json::to_value(&config)?;
        db::upsert_external_source(
            &self.pool,
            &row_id,
            workspace_id,
            PROVIDER,
            "paired",
            Some(&cd),
        )
        .await?;

        // Drop this instance's copy now; every other instance retires its own
        // on its next use, when the row's new generation no longer matches.
        if let Some((_, old)) = self.sessions.remove(workspace_id) {
            old.ref_cache.clear();
        }
        Ok(PairResult {
            display_name: Some("1Password".into()),
        })
    }

    /// 1Password is a value-source for explicit secrets (resolved via the
    /// PolicyEngine secret-injection path), not a hostname-matched vault racer,
    /// so it never participates in the Bitwarden-style credential race.
    async fn request_credential(
        &self,
        _workspace_id: &str,
        _hostname: &str,
    ) -> Option<ExternalSourceCredential> {
        None
    }

    async fn status(&self, workspace_id: &str) -> ProviderStatus {
        let session = match self.load_session(workspace_id).await {
            Ok(Some(s)) => s,
            Ok(None) => {
                return ProviderStatus {
                    connected: false,
                    name: None,
                    status_data: None,
                }
            }
            Err(e) => {
                return ProviderStatus {
                    connected: false,
                    name: None,
                    status_data: Some(serde_json::json!({ "last_error": e.to_string() })),
                }
            }
        };

        let connected = live_check(&session).await;
        let last_err = session
            .last_error
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();

        ProviderStatus {
            connected,
            name: None,
            status_data: Some(serde_json::json!({ "last_error": last_err })),
        }
    }

    async fn disconnect(&self, workspace_id: &str) -> Result<()> {
        if let Some((_, session)) = self.sessions.remove(workspace_id) {
            session.ref_cache.clear();
        }
        Ok(())
    }
}

// ── Helpers ──────────────────────────────────────────────────────────────

/// Live connectivity check for `status`, gated by the error cooldown and a
/// short positive TTL so dashboard polling doesn't hammer 1Password.
async fn live_check(session: &OnePasswordSession) -> bool {
    if session.in_error_cooldown() {
        return false;
    }
    if session
        .last_ok
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .is_some_and(|t| t.elapsed() < STATUS_OK_TTL)
    {
        return true;
    }
    match onepassword_api::validate(session.decrypted_sa_token.expose()).await {
        Ok(()) => {
            *session
                .last_error
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
            *session
                .last_ok
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
            true
        }
        Err(e) => {
            *session
                .last_error
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(e.to_string());
            *session
                .error_until
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) =
                Some(Instant::now() + ERROR_COOLDOWN);
            false
        }
    }
}

fn op_err_to_external_source(e: OpError) -> ExternalSourceError {
    match e {
        OpError::NotFound(m) => ExternalSourceError::NotFound(m),
        OpError::BadRequest(m) => ExternalSourceError::BadRequest(m),
        OpError::Transient(m) => ExternalSourceError::Internal(m),
    }
}

// ── Tests ───────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// 1Password gives a value to a secret that names it. Asked by host,
    /// as a password manager that fills in logins is, it answers nothing,
    /// for any vault and any host.
    #[tokio::test]
    async fn asked_by_host_it_answers_nothing() {
        // Nothing is read from the pool here: it never connects.
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused@127.0.0.1:1/unused")
            .expect("a lazy pool");
        let key = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [7u8; 32]);
        let crypto = Arc::new(CryptoService::from_base64_key(&key).expect("a key"));
        let provider = OnePasswordSourceProvider::new(pool, crypto);
        for (vault, host) in [
            ("v1", "api.example.com"),
            ("v1", "my.1password.com"),
            ("another-vault", "api.anthropic.com"),
            ("", ""),
        ] {
            assert!(
                provider.request_credential(vault, host).await.is_none(),
                "{vault} {host}"
            );
        }
    }

    #[test]
    fn config_round_trip() {
        let config = OnePasswordConfig {
            encrypted_service_account_token: "iv:tag:ct".into(),
        };
        let json = serde_json::to_value(&config).unwrap();
        let back: OnePasswordConfig = serde_json::from_value(json).unwrap();
        assert_eq!(back.encrypted_service_account_token, "iv:tag:ct");
    }

    #[test]
    fn config_ignores_legacy_mappings() {
        // Rows written before the value-source refactor carry a `mappings` key.
        // It must deserialize cleanly (ignored) so existing connections keep working.
        let json = serde_json::json!({
            "encrypted_service_account_token": "iv:tag:ct",
            "mappings": { "api.anthropic.com": "op://API Keys/Anthropic/credential" },
        });
        let config: OnePasswordConfig = serde_json::from_value(json).unwrap();
        assert_eq!(config.encrypted_service_account_token, "iv:tag:ct");
    }

    #[test]
    fn op_error_maps_to_the_right_external_source_error_class() {
        // This mapping is the contract that drives the HTTP status the picker
        // returns (404 / 400 / 500), so pin each classification.
        assert!(matches!(
            op_err_to_external_source(OpError::NotFound("x".into())),
            ExternalSourceError::NotFound(_)
        ));
        assert!(matches!(
            op_err_to_external_source(OpError::BadRequest("x".into())),
            ExternalSourceError::BadRequest(_)
        ));
        assert!(matches!(
            op_err_to_external_source(OpError::Transient("x".into())),
            ExternalSourceError::Internal(_)
        ));
    }

    #[test]
    fn the_sweep_drops_only_expired_values() {
        let session = OnePasswordSession {
            decrypted_sa_token: crypto::Secret::new("t"),
            generation: ExternalSourceGeneration(1),
            ref_cache: DashMap::new(),
            last_used: Mutex::new(Instant::now()),
            last_error: Mutex::new(None),
            error_until: Mutex::new(None),
            last_ok: Mutex::new(None),
        };
        let now = Instant::now();
        for (op_ref, expires_at) in [
            ("op://v/old/f", now),
            ("op://v/new/f", now + RESOLVE_CACHE_TTL),
        ] {
            session.ref_cache.insert(
                op_ref.into(),
                CachedRef {
                    value: Some("x".into()),
                    expires_at,
                },
            );
        }
        session.drop_expired(now);
        assert!(!session.ref_cache.contains_key("op://v/old/f"));
        assert!(session.ref_cache.contains_key("op://v/new/f"));
    }

    // ── Cross-instance revocation, over a real Postgres ─────────────────
    //
    // Two providers over one database stand in for two gateway instances. The
    // pair/disconnect "through instance A" is the row write it performs, so
    // these drive the row directly (pairing itself dials the 1Password
    // service) and assert on what instance B serves.

    use crate::test_support::{seed_workspace, test_crypto, test_pool};
    use crate::ExternalSourceService;

    /// Write the connection row the way `pair` does, for `token`.
    async fn write_pairing(pool: &PgPool, crypto: &CryptoService, workspace_id: &str, token: &str) {
        let (org_id, row_id) = db::find_external_source_owner(pool, workspace_id, PROVIDER)
            .await
            .expect("owner")
            .expect("workspace");
        let owner = owners::EXTERNAL_SOURCE_ONEPASSWORD_TOKEN.owner(&org_id, &row_id);
        let config = OnePasswordConfig {
            encrypted_service_account_token: crypto.encrypt(token, &owner).await.expect("encrypt"),
        };
        let cd = serde_json::to_value(&config).expect("serialize");
        db::upsert_external_source(pool, &row_id, workspace_id, PROVIDER, "paired", Some(&cd))
            .await
            .expect("upsert");
    }

    async fn token_served(
        provider: &OnePasswordSourceProvider,
        workspace_id: &str,
    ) -> Option<String> {
        provider
            .load_session(workspace_id)
            .await
            .expect("load session")
            .map(|s| s.decrypted_sa_token.expose().to_string())
    }

    #[tokio::test]
    async fn a_re_pair_on_another_instance_replaces_the_cached_token() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let ws = seed_workspace(&pool, "vop1").await;
        let crypto = test_crypto();
        let b = OnePasswordSourceProvider::new(pool.clone(), Arc::clone(&crypto));

        write_pairing(&pool, &crypto, &ws, "token-one").await;
        assert_eq!(token_served(&b, &ws).await.as_deref(), Some("token-one"));

        // Re-paired through another instance: B's cached session is stale.
        write_pairing(&pool, &crypto, &ws, "token-two").await;
        assert_eq!(token_served(&b, &ws).await.as_deref(), Some("token-two"));
    }

    #[tokio::test]
    async fn a_disconnect_on_another_instance_drops_the_cached_session() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let ws = seed_workspace(&pool, "vop2").await;
        let crypto = test_crypto();
        let a = Arc::new(OnePasswordSourceProvider::new(
            pool.clone(),
            Arc::clone(&crypto),
        ));
        let b = OnePasswordSourceProvider::new(pool.clone(), Arc::clone(&crypto));
        let service_a = ExternalSourceService::new(
            vec![Arc::clone(&a) as Arc<dyn ExternalSourceProvider>],
            pool.clone(),
        );

        write_pairing(&pool, &crypto, &ws, "token-one").await;
        assert_eq!(token_served(&b, &ws).await.as_deref(), Some("token-one"));

        service_a
            .disconnect(&ws, PROVIDER)
            .await
            .expect("disconnect");

        assert_eq!(token_served(&b, &ws).await, None);
        assert!(
            !b.sessions.contains_key(&ws),
            "the revoked token must not stay resident on B"
        );
        // And the resolve path refuses rather than reaching 1Password.
        assert!(matches!(
            b.resolve_ref(&ws, "op://v/i/f").await,
            Err(ExternalSourceError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn a_current_session_is_reused_not_reloaded() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let ws = seed_workspace(&pool, "vop3").await;
        let crypto = test_crypto();
        let b = OnePasswordSourceProvider::new(pool.clone(), Arc::clone(&crypto));

        write_pairing(&pool, &crypto, &ws, "token-one").await;
        let first = b.load_session(&ws).await.expect("load").expect("session");
        let second = b.load_session(&ws).await.expect("load").expect("session");
        assert!(
            Arc::ptr_eq(&first, &second),
            "an unchanged row must keep its session"
        );
    }

    #[tokio::test]
    async fn a_disconnect_never_reaches_another_workspaces_session() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let ws_x = seed_workspace(&pool, "vop5x").await;
        let ws_y = seed_workspace(&pool, "vop5y").await;
        let crypto = test_crypto();
        let a = Arc::new(OnePasswordSourceProvider::new(
            pool.clone(),
            Arc::clone(&crypto),
        ));
        let b = OnePasswordSourceProvider::new(pool.clone(), Arc::clone(&crypto));
        let service_a = ExternalSourceService::new(
            vec![Arc::clone(&a) as Arc<dyn ExternalSourceProvider>],
            pool.clone(),
        );

        write_pairing(&pool, &crypto, &ws_x, "token-x").await;
        write_pairing(&pool, &crypto, &ws_y, "token-y").await;
        let y_before = b.load_session(&ws_y).await.expect("load").expect("session");
        assert_eq!(token_served(&b, &ws_x).await.as_deref(), Some("token-x"));

        // Workspace X disconnects; workspace Y's connection is untouched.
        service_a
            .disconnect(&ws_x, PROVIDER)
            .await
            .expect("disconnect");

        assert_eq!(token_served(&b, &ws_x).await, None);
        let y_after = b.load_session(&ws_y).await.expect("load").expect("session");
        assert_eq!(y_after.decrypted_sa_token, "token-y");
        assert!(
            Arc::ptr_eq(&y_before, &y_after),
            "another workspace's session must not even be reloaded"
        );
    }

    #[tokio::test]
    async fn a_database_error_fails_closed_and_keeps_the_session() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let ws = seed_workspace(&pool, "vop4").await;
        let crypto = test_crypto();
        write_pairing(&pool, &crypto, &ws, "token-one").await;

        // B on its own pool, so closing it simulates B losing the database.
        let url = std::env::var("GATEWAY_TEST_DATABASE_URL").expect("url");
        let b_pool = db::create_pool(&url).await.expect("pool");
        let b = OnePasswordSourceProvider::new(b_pool.clone(), Arc::clone(&crypto));
        assert_eq!(token_served(&b, &ws).await.as_deref(), Some("token-one"));

        b_pool.close().await;
        assert!(
            matches!(
                b.load_session(&ws).await,
                Err(ExternalSourceError::Internal(_))
            ),
            "an unverifiable session must not be served"
        );
        assert!(
            b.sessions.contains_key(&ws),
            "a database blip must not tear the session down"
        );
    }
}

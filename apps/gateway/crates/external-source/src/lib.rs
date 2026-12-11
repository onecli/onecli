//! External sources: provider-agnostic credential fetching from outside password managers.
//!
//! The `ExternalSourceProvider` trait defines the interface for each source (Bitwarden, etc.).
//! `ExternalSourceService` is the orchestrator that routes requests to the correct provider.
//!
//! ## Sessions are a cache of the `external_sources` row
//!
//! Providers hold a per-workspace session in memory (the decrypted 1Password
//! token, the live Bitwarden client). Several gateway instances run over one
//! database, and a pair or disconnect lands on only one of them — so the row,
//! not any instance's memory, is the truth. Every use of a cached session
//! first re-reads the row's [`db::ExternalSourceGeneration`] (`check_session`): a
//! deleted row means the connection was disconnected (drop the session, serve
//! nothing), a changed generation means it was re-paired (drop and reload).
//! The probe is one indexed point read; a session is never trusted on memory
//! alone.

pub mod bitwarden;
pub mod bitwarden_db;
pub mod keepersecurity;
pub mod keepersecurity_api;
pub mod onepassword;
pub mod onepassword_api;
#[cfg(test)]
mod test_support;

use std::sync::Arc;

use anyhow::{anyhow, Result};
use async_trait::async_trait;
use axum::response::{IntoResponse, Response};
use db::ExternalSourceGeneration;
use hyper::StatusCode;
use sqlx::PgPool;

// ── Types ───────────────────────────────────────────────────────────────

/// Provider-agnostic credential returned by any vault provider.
pub struct ExternalSourceCredential {
    pub username: Option<String>,
    pub password: Option<String>,
}

/// Never prints the password, so a credential one `?` away from a log line
/// stays out of it.
impl std::fmt::Debug for ExternalSourceCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ExternalSourceCredential")
            .field("username", &self.username)
            .field("password", &self.password.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

/// Result of a successful pairing operation.
#[derive(Debug)]
pub struct PairResult {
    /// Human-readable name for the connection (shown in UI).
    pub display_name: Option<String>,
}

/// Connection status for a provider.
#[derive(Debug)]
pub struct ProviderStatus {
    pub connected: bool,
    pub name: Option<String>,
    /// Provider-specific status details (e.g. fingerprint for Bitwarden).
    /// Serialized as-is into the API response as `status_data`.
    pub status_data: Option<serde_json::Value>,
}

// ── Errors ──────────────────────────────────────────────────────────────

/// Error type for vault operations that maps cleanly to HTTP responses.
#[derive(Debug)]
pub enum ExternalSourceError {
    BadRequest(String),
    Forbidden(String),
    NotFound(String),
    Internal(String),
}

impl std::fmt::Display for ExternalSourceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadRequest(m) | Self::Forbidden(m) | Self::NotFound(m) | Self::Internal(m) => {
                write!(f, "{m}")
            }
        }
    }
}

impl IntoResponse for ExternalSourceError {
    fn into_response(self) -> Response {
        let (status, msg) = match self {
            ExternalSourceError::BadRequest(m) => (StatusCode::BAD_REQUEST, m),
            ExternalSourceError::Forbidden(m) => (StatusCode::FORBIDDEN, m),
            ExternalSourceError::NotFound(m) => (StatusCode::NOT_FOUND, m),
            ExternalSourceError::Internal(m) => (StatusCode::INTERNAL_SERVER_ERROR, m),
        };
        (status, axum::Json(serde_json::json!({ "error": msg }))).into_response()
    }
}

// ── Trait ────────────────────────────────────────────────────────────────

#[async_trait]
pub trait ExternalSourceProvider: Send + Sync {
    /// Provider identifier (e.g., "bitwarden").
    fn provider_name(&self) -> &'static str;

    /// Pair with the vault using provider-specific credentials.
    async fn pair(&self, workspace_id: &str, params: &serde_json::Value) -> Result<PairResult>;

    /// Request a credential for a hostname from this workspace's vault.
    async fn request_credential(
        &self,
        workspace_id: &str,
        hostname: &str,
    ) -> Option<ExternalSourceCredential>;

    /// Get connection status for this workspace.
    async fn status(&self, workspace_id: &str) -> ProviderStatus;

    /// Disconnect and clean up.
    async fn disconnect(&self, workspace_id: &str) -> Result<()>;
}

// ── Orchestrator ────────────────────────────────────────────────────────

/// Provider-agnostic vault service. Routes operations to the correct provider
/// by name, iterates all providers for credential lookups.
pub struct ExternalSourceService {
    providers: Vec<Arc<dyn ExternalSourceProvider>>,
    pool: PgPool,
}

impl ExternalSourceService {
    pub fn new(providers: Vec<Arc<dyn ExternalSourceProvider>>, pool: PgPool) -> Self {
        Self { providers, pool }
    }

    /// Ask the vault's paired password managers for a credential, in order,
    /// until one answers. Only the providers in `listed` are asked: the ones
    /// the agent session lists. An empty list asks nobody. The answer comes
    /// with the name of the manager that gave it, so a caller that keeps
    /// the credential can drop it when the session stops listing that one.
    pub async fn request_credential(
        &self,
        workspace_id: &str,
        hostname: &str,
        listed: &[String],
    ) -> Option<(&'static str, ExternalSourceCredential)> {
        let asked = self
            .providers
            .iter()
            .filter(|p| listed.iter().any(|name| name == p.provider_name()));
        for provider in asked {
            if let Some(cred) = provider.request_credential(workspace_id, hostname).await {
                return Some((provider.provider_name(), cred));
            }
        }
        None
    }

    /// Pair with a specific provider. The provider owns DB persistence.
    pub async fn pair(
        &self,
        workspace_id: &str,
        provider: &str,
        params: &serde_json::Value,
    ) -> Result<PairResult> {
        let p = self.find_provider(provider)?;
        p.pair(workspace_id, params).await
    }

    /// Get status for a specific provider.
    pub async fn status(&self, workspace_id: &str, provider: &str) -> Option<ProviderStatus> {
        let p = self.find_provider(provider).ok()?;
        Some(p.status(workspace_id).await)
    }

    /// Disconnect a specific provider.
    ///
    /// The row goes first: it is what every OTHER gateway instance checks its
    /// cached session against, so deleting it is the revocation. The local
    /// purge after it only frees this instance's copy sooner.
    pub async fn disconnect(&self, workspace_id: &str, provider: &str) -> Result<()> {
        let p = self.find_provider(provider)?;
        db::delete_external_source(&self.pool, workspace_id, provider).await?;
        p.disconnect(workspace_id).await?;
        Ok(())
    }

    fn find_provider(&self, name: &str) -> Result<&dyn ExternalSourceProvider> {
        self.providers
            .iter()
            .find(|p| p.provider_name() == name)
            .map(|p| p.as_ref())
            .ok_or_else(|| anyhow!("unknown vault provider: {}", name))
    }
}

// ── Session freshness ───────────────────────────────────────────────────

/// What the row says about a cached session.
#[derive(Debug, PartialEq, Eq)]
#[must_use = "a session check that is ignored revokes nothing"]
pub(crate) enum SessionCheck {
    /// The row still carries the generation the session was loaded at.
    Current,
    /// The row was rewritten since (a re-pair, possibly on another instance),
    /// or the session never saw the row it now has: its credentials are
    /// superseded and it must be reloaded.
    Superseded,
    /// The row is gone (a disconnect, possibly on another instance): the
    /// session must be dropped and nothing served.
    Gone,
}

/// Classify a cached session against the row's current generation.
///
/// `cached` is `None` for a session that has not yet observed its row (a
/// Bitwarden pairing in progress): it is never `Current`.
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
/// Returns the database error when the row cannot be read. It is never
/// guessed at: the caller fails this one operation closed and KEEPS the
/// session, so a database blip neither serves a credential it could not
/// verify nor tears down every live session.
pub(crate) async fn check_session(
    pool: &PgPool,
    workspace_id: &str,
    provider: &str,
    cached: Option<ExternalSourceGeneration>,
) -> Result<SessionCheck> {
    let current = db::find_external_source_generation(pool, workspace_id, provider).await?;
    Ok(classify_session(cached, current))
}

#[cfg(test)]
mod tests {
    use super::*;

    const G1: ExternalSourceGeneration = ExternalSourceGeneration(41);
    const G2: ExternalSourceGeneration = ExternalSourceGeneration(42);

    #[test]
    fn a_session_is_current_only_while_the_row_carries_its_generation() {
        assert_eq!(classify_session(Some(G1), Some(G1)), SessionCheck::Current);
        // Re-paired (on any instance): the row moved on.
        assert_eq!(
            classify_session(Some(G1), Some(G2)),
            SessionCheck::Superseded
        );
        // Disconnected (on any instance): the row is gone.
        assert_eq!(classify_session(Some(G1), None), SessionCheck::Gone);
    }

    #[test]
    fn credential_debug_redacts_the_password() {
        let cred = ExternalSourceCredential {
            username: Some("bot".into()),
            password: Some("sk-live-secret".into()),
        };
        let shown = format!("{cred:?}");
        assert!(shown.contains("bot"), "{shown}");
        assert!(shown.contains("<redacted>"), "{shown}");
        assert!(!shown.contains("sk-live-secret"), "{shown}");
    }

    /// A provider that answers every host, and counts how often it is asked.
    struct Answers {
        name: &'static str,
        asked: std::sync::atomic::AtomicUsize,
    }

    #[async_trait]
    impl ExternalSourceProvider for Answers {
        fn provider_name(&self) -> &'static str {
            self.name
        }
        async fn pair(&self, _: &str, _: &serde_json::Value) -> Result<PairResult> {
            anyhow::bail!("not paired in this test")
        }
        async fn request_credential(&self, _: &str, _: &str) -> Option<ExternalSourceCredential> {
            self.asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Some(ExternalSourceCredential {
                username: Some(self.name.to_string()),
                password: None,
            })
        }
        async fn status(&self, _: &str) -> ProviderStatus {
            ProviderStatus {
                connected: true,
                name: None,
                status_data: None,
            }
        }
        async fn disconnect(&self, _: &str) -> Result<()> {
            Ok(())
        }
    }

    /// A password manager is asked only when the session lists it. One the
    /// session does not list is never called, even though it would answer.
    #[tokio::test]
    async fn only_a_listed_password_manager_is_asked() {
        // Named after no real password manager: the real ones differ in
        // what they answer by host (1Password answers nothing).
        let provider = |name| {
            Arc::new(Answers {
                name,
                asked: std::sync::atomic::AtomicUsize::new(0),
            })
        };
        let (first, second) = (provider("first"), provider("second"));
        // Nothing is read from the pool here: it never connects.
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused@127.0.0.1:1/unused")
            .expect("a lazy pool");
        let service = ExternalSourceService::new(vec![first.clone(), second.clone()], pool);
        let asked = |p: &Arc<Answers>| p.asked.load(std::sync::atomic::Ordering::SeqCst);

        // Nothing listed: nobody is asked.
        assert!(service
            .request_credential("v1", "api.example.com", &[])
            .await
            .is_none());
        assert_eq!((asked(&first), asked(&second)), (0, 0));

        // The second one listed: only it is asked, though the first would
        // have answered.
        let (from, cred) = service
            .request_credential("v1", "api.example.com", &["second".to_string()])
            .await
            .expect("the listed one answers");
        assert_eq!(from, "second");
        assert_eq!(cred.username.as_deref(), Some("second"));
        assert_eq!((asked(&first), asked(&second)), (0, 1));

        // A name no provider has asks nobody.
        assert!(service
            .request_credential("v1", "api.example.com", &["third".to_string()])
            .await
            .is_none());
        assert_eq!((asked(&first), asked(&second)), (0, 1));
    }

    #[test]
    fn a_session_that_never_saw_its_row_is_never_current() {
        assert_eq!(classify_session(None, Some(G1)), SessionCheck::Superseded);
        assert_eq!(classify_session(None, None), SessionCheck::Gone);
    }
}

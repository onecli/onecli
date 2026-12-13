//! Gateway authentication.
//!
//! One module serves both editions:
//!
//! - **API keys** (`Authorization: Bearer oc_...`): workspace keys and org keys
//!   (`oc_org_*`) validate everywhere. An `oc_` bearer COMMITS the request to
//!   key auth — a failed validation is a hard 401, never a fallthrough to
//!   session auth (see `classify_bearer`). LIVENESS (the key's user still an
//!   active member of the key's org) is re-checked in every edition; the ROLE
//!   rechecks (org-key admin, workspace-key access binding) run only where the
//!   build installs a [`RoleCheck`].
//! - **Sessions**: the build's [`SessionValidator`] when one is installed;
//!   otherwise the self-hosted session cookie, a signed token backed by a
//!   `sessions` row, so signing out or revoking takes effect here immediately.
//!   There is no third arm: a request without a valid credential is anonymous.
//! - **Workspace resolution**: the cloud edition is multi-workspace and requires a
//!   validated `X-Workspace-Id` (the web sets it from the URL) — never a silent
//!   default. The onprem edition falls back to the caller's default workspace.
//!   Either way a session reaches a workspace only through the same two checks
//!   a workspace key passes: LIVENESS always, and the ROLE check where the
//!   build installs one.

use std::sync::OnceLock;

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use base64::Engine as _;
use hyper::HeaderMap;
use ring::hmac;
use sqlx::PgPool;
use tracing::warn;

use crate::credentials::{self, CredentialHasher, Family, PepperMatch};
use crate::GatewayState;

// ── AuthError ────────────────────────────────────────────────────────────

/// Authentication error — always returns 401 Unauthorized. The payload is
/// public so an installed [`SessionValidator`] constructs the same error
/// shape as the shared arms.
#[derive(Debug)]
pub struct AuthError(pub String);

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "auth error: {}", self.0)
    }
}

impl IntoResponse for AuthError {
    fn into_response(self) -> axum::response::Response {
        (StatusCode::UNAUTHORIZED, self.0).into_response()
    }
}

// ── Cached env reads ─────────────────────────────────────────────────────

/// The secret session cookies are checked with: the first of
/// `BETTER_AUTH_SECRET`, `AUTH_SECRET` that holds anything but whitespace,
/// exactly as set (it keys the HMAC, so it is never trimmed). A blank one is
/// skipped, not taken: an env file can hold an empty `BETTER_AUTH_SECRET=`
/// line, and a compose file can pass `${BETTER_AUTH_SECRET:-}` through empty.
/// The API signs with the value it picks by the same rule
/// (`sessionSecret` in packages/api/src/lib/session-secret.ts), so a change
/// here is a change there.
fn better_auth_secret() -> Option<&'static str> {
    static SECRET: OnceLock<Option<String>> = OnceLock::new();
    SECRET
        .get_or_init(|| {
            pick_session_secret(
                std::env::var("BETTER_AUTH_SECRET").ok(),
                std::env::var("AUTH_SECRET").ok(),
            )
        })
        .as_deref()
}

fn pick_session_secret(better_auth: Option<String>, auth: Option<String>) -> Option<String> {
    [better_auth, auth]
        .into_iter()
        .flatten()
        .find(|s| !s.trim().is_empty())
}

/// The role-recheck seam. The composition root installs a resolver when the
/// build carries one; with none installed the role layer stands down (every
/// active member of the org is trusted). LIVENESS stays unconditional either
/// way.
#[async_trait::async_trait]
pub trait RoleCheck: Send + Sync {
    /// Whether the user still holds admin/owner in the org.
    async fn user_is_org_admin(
        &self,
        pool: &PgPool,
        user_id: &str,
        organization_id: &str,
    ) -> anyhow::Result<bool>;
    /// Whether the user still holds per-workspace access (org admin/owner or
    /// a grant on the workspace, direct or via a group).
    async fn user_can_manage_workspace(
        &self,
        pool: &PgPool,
        user_id: &str,
        workspace_id: &str,
    ) -> anyhow::Result<bool>;
    /// The workspace a session gets when its request names none: one the
    /// user holds per-workspace access to, or `None`.
    ///
    /// The pick is the twin of `findUsableDefaultWorkspace`
    /// (`packages/api/src/services/default-workspace.ts`), so the API and the
    /// gateway put the same person in the same workspace: in the organization
    /// of their oldest active membership, the oldest workspace they created
    /// when they may use it, otherwise the oldest one they may use. A user
    /// who created none gets none. Oldest is `created_at`, then `id`.
    async fn default_workspace_for_user(
        &self,
        pool: &PgPool,
        user_id: &str,
    ) -> anyhow::Result<Option<String>>;
}

/// The installed role check, as every use below names it.
type Roles = dyn RoleCheck;

static ROLE_RESOLVER: OnceLock<Box<Roles>> = OnceLock::new();

/// The installed resolver, if the build carries one.
fn role_resolver() -> Option<&'static Roles> {
    ROLE_RESOLVER.get().map(|resolver| &**resolver)
}

/// The ROLE check for a workspace a request names. With no resolver the role
/// layer stands down and every active member passes (the flat team).
/// LIVENESS is the caller's: this never replaces `user_can_access_workspace`.
async fn role_allows_workspace(
    resolver: Option<&Roles>,
    pool: &PgPool,
    user_id: &str,
    workspace_id: &str,
) -> anyhow::Result<bool> {
    match resolver {
        Some(resolver) => {
            resolver
                .user_can_manage_workspace(pool, user_id, workspace_id)
                .await
        }
        None => Ok(true),
    }
}

/// The workspace of a session request that names none (onprem only).
///
/// With a resolver it is the resolver's pick, and the check a named workspace
/// passes is then asked about that pick and has the last word: a pick it
/// refuses is no workspace. So leaving the header out reaches nothing the
/// header would refuse, even if the two readings of the rule ever drift.
/// With none it is the organization's oldest workspace, as it has always
/// been on a flat team.
async fn default_session_workspace(
    resolver: Option<&Roles>,
    pool: &PgPool,
    user_id: &str,
) -> anyhow::Result<Option<String>> {
    let Some(resolver) = resolver else {
        return db::find_default_workspace_id_by_user(pool, user_id).await;
    };
    let Some(picked) = resolver.default_workspace_for_user(pool, user_id).await? else {
        return Ok(None);
    };
    if role_allows_workspace(Some(resolver), pool, user_id, &picked).await? {
        return Ok(Some(picked));
    }
    warn!(user_id = %user_id, workspace_id = %picked, "auth: the default pick was refused by the check");
    Ok(None)
}

/// Install the role resolver. Called once at startup by the composition root;
/// a second call is a startup-order bug and panics.
pub fn install_role_resolver(resolver: Box<Roles>) {
    if ROLE_RESOLVER.set(resolver).is_err() {
        panic!("role resolver installed twice");
    }
}

static WORKSPACE_FALLBACK: OnceLock<bool> = OnceLock::new();

/// Install whether a session request without a workspace header falls back
/// to the caller's default workspace. Called once at startup by the
/// composition root; a second call is a startup-order bug and panics.
pub fn install_default_workspace_fallback(fallback: bool) {
    if WORKSPACE_FALLBACK.set(fallback).is_err() {
        panic!("default workspace fallback installed twice");
    }
}

/// The installed answer. Nothing installed fails closed: the header is
/// required.
fn default_workspace_fallback() -> bool {
    WORKSPACE_FALLBACK.get().copied().unwrap_or(false)
}

/// How a session request's workspace is resolved when no validated
/// `X-Workspace-Id` header is present: the caller's default workspace
/// (org, then first workspace) when the build allows the fallback, else a
/// refusal, never a silent default. Takes the answer as a parameter so
/// both arms are table-tested; the hook is read only at the call site.
#[derive(Debug, PartialEq, Eq)]
enum SessionWorkspaceResolution {
    /// The validated header workspace wins, always.
    Workspace(String),
    /// No fallback, header absent: 401. The web always names the workspace.
    RequireHeader,
    /// Fallback allowed, header absent: resolve the caller's default workspace.
    DefaultFallback,
}

fn session_workspace_resolution(
    header_workspace: Option<String>,
    fallback: bool,
) -> SessionWorkspaceResolution {
    match (header_workspace, fallback) {
        (Some(id), _) => SessionWorkspaceResolution::Workspace(id),
        (None, false) => SessionWorkspaceResolution::RequireHeader,
        (None, true) => SessionWorkspaceResolution::DefaultFallback,
    }
}

// ── Extractors ───────────────────────────────────────────────────────────

/// Authenticated user with a required workspace. Used by most gateway routes.
/// Equivalent to the Node API's `auth()` (requireWorkspace: true, the default).
///
/// Add as an Axum handler parameter to require authentication:
/// ```ignore
/// async fn list_secrets(auth: AuthUser) -> impl IntoResponse { ... }
/// ```
pub struct AuthUser {
    pub user_id: String,
    pub workspace_id: String,
    pub auth_method: String,
}

/// Apply the existing control-plane role policy after SQL tenant fencing.
/// SQL tenant fencing and key-scope checks remain the caller's responsibility.
pub async fn can_test_connection(
    pool: &PgPool,
    user_id: &str,
    workspace_id: Option<&str>,
    organization_id: &str,
) -> anyhow::Result<bool> {
    match (ROLE_RESOLVER.get(), workspace_id) {
        (Some(resolver), None) => {
            resolver
                .user_is_org_admin(pool, user_id, organization_id)
                .await
        }
        (Some(resolver), Some(workspace_id)) => {
            resolver
                .user_can_manage_workspace(pool, user_id, workspace_id)
                .await
        }
        (None, _) => Ok(true),
    }
}

impl FromRequestParts<GatewayState> for AuthUser {
    type Rejection = AuthError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &GatewayState,
    ) -> Result<Self, Self::Rejection> {
        let pool = &state.policy_engine.pool;

        // An `oc_` bearer COMMITS the request to API-key auth: a failed
        // validation is a hard 401, never a session fallthrough (see
        // `classify_bearer`).
        if let Some(auth) = key_auth(pool, &state.policy_engine.credentials, &parts.headers).await?
        {
            // An org key must name its workspace explicitly on workspace routes —
            // in every edition (there is no meaningful default inside an org).
            // The key itself is VALID here; the missing workspace gets its own
            // user-actionable 401, distinct from "invalid API key".
            let workspace_id = auth.workspace_id.ok_or_else(|| {
                warn!(
                    auth_method = %auth.auth_method,
                    "api key auth: X-Workspace-Id header is required"
                );
                AuthError("X-Workspace-Id (formerly X-Project-Id) header is required".to_string())
            })?;
            return Ok(Self {
                user_id: auth.user_id,
                workspace_id,
                auth_method: auth.auth_method,
            });
        }

        // No `oc_` bearer present — session auth.
        let session = validate_session(pool, &parts.headers).await?;

        // A validated X-Workspace-Id always wins; the header-less decision is the
        // build's answer (see `session_workspace_resolution`).
        let header_workspace =
            optional_workspace_header(&parts.headers, &session.user_id, pool).await?;
        let workspace_id =
            match session_workspace_resolution(header_workspace, default_workspace_fallback()) {
                SessionWorkspaceResolution::Workspace(id) => id,
                SessionWorkspaceResolution::RequireHeader => {
                    warn!(user_id = %session.user_id, "auth: X-Workspace-Id header is required");
                    return Err(AuthError(
                        "X-Workspace-Id (formerly X-Project-Id) header is required".to_string(),
                    ));
                }
                SessionWorkspaceResolution::DefaultFallback => {
                    default_session_workspace(role_resolver(), pool, &session.user_id)
                        .await
                        .map_err(|e| {
                            warn!(error = %e, "auth: failed to resolve workspace");
                            AuthError("internal error".to_string())
                        })?
                        .ok_or_else(|| {
                            warn!(user_id = %session.user_id, "auth: no vault found for user");
                            AuthError("no vault found".to_string())
                        })?
                }
            };

        Ok(Self {
            user_id: session.user_id,
            workspace_id,
            auth_method: session.auth_method.to_string(),
        })
    }
}

/// Authenticated user with an optional workspace. Used by org-level routes.
/// Equivalent to the Node API's `auth({ requireWorkspace: false })`.
///
/// `organization_id` is `Some` only for an org API key (`oc_org_*`); a workspace
/// key or a workspace-scoped browser session leaves it `None`, and org-level
/// handlers reject that with 403 (the credential is valid but not org-scoped).
pub struct OrgAuthUser {
    pub user_id: String,
    #[allow(dead_code)]
    pub workspace_id: Option<String>,
    pub organization_id: Option<String>,
    /// Whether the caller proved itself with a workspace key (`oc_`), which
    /// reaches one workspace and never an organization route. Typed, so no
    /// reader has to parse `auth_method`.
    pub workspace_key: bool,
    pub auth_method: String,
}

impl OrgAuthUser {
    /// Require a workspace ID, returning an auth error if absent.
    /// Equivalent to the Node API's `requireWorkspaceId(auth)`.
    #[allow(dead_code)]
    pub fn require_workspace_id(&self) -> Result<&str, AuthError> {
        self.workspace_id.as_deref().ok_or_else(|| {
            AuthError("X-Workspace-Id (formerly X-Project-Id) header is required".to_string())
        })
    }
}

impl FromRequestParts<GatewayState> for OrgAuthUser {
    type Rejection = AuthError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &GatewayState,
    ) -> Result<Self, Self::Rejection> {
        let pool = &state.policy_engine.pool;

        // An `oc_` bearer COMMITS the request to API-key auth: a failed
        // validation is a hard 401, never a session fallthrough (see
        // `classify_bearer`).
        if let Some(auth) = key_auth(pool, &state.policy_engine.credentials, &parts.headers).await?
        {
            return Ok(Self {
                user_id: auth.user_id,
                workspace_id: auth.workspace_id,
                workspace_key: auth.organization_id.is_none(),
                organization_id: auth.organization_id,
                auth_method: auth.auth_method,
            });
        }

        // No `oc_` bearer present — session auth. Workspace is optional here (org-level
        // routes); take it from X-Workspace-Id when present (validated), and
        // never fall back to a default workspace. A browser session carries no
        // organization scope (that would need a validated X-Organization-Id —
        // a follow-up); org-only routes therefore 403 a session for now.
        let session = validate_session(pool, &parts.headers).await?;

        let workspace_id =
            optional_workspace_header(&parts.headers, &session.user_id, pool).await?;

        Ok(Self {
            user_id: session.user_id,
            workspace_id,
            organization_id: None,
            workspace_key: false,
            auth_method: session.auth_method.to_string(),
        })
    }
}

/// Resolve the workspace from the `X-Workspace-Id` header. Returns `None` when the
/// header is absent, the validated workspace when the user is a member of its
/// organization, or an auth error when the header names a workspace the user may
/// not access.
async fn optional_workspace_header(
    headers: &HeaderMap,
    user_id: &str,
    pool: &PgPool,
) -> Result<Option<String>, AuthError> {
    let Some(workspace_id) = headers
        .get("x-workspace-id")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty())
        // Rename compat (temporary): the legacy X-Project-Id fills absence
        // only — a canonical header always wins — and the value still goes
        // through the same access check below.
        .or_else(|| common::compat::legacy_workspace_header(headers))
    else {
        return Ok(None);
    };

    let allowed = db::user_can_access_workspace(pool, user_id, workspace_id)
        .await
        .map_err(|e| {
            warn!(error = %e, "auth: failed to verify workspace access");
            AuthError("internal error".to_string())
        })?;

    if !allowed {
        warn!(
            user_id = %user_id,
            workspace_id = %workspace_id,
            "auth: user is not a member of the workspace's organization"
        );
        // Don't disclose whether the workspace exists.
        return Err(AuthError("vault not found".to_string()));
    }

    // ROLE, where a resolver is installed: the same per-workspace check a
    // workspace key passes in `validate_api_key`. Without it any member of the
    // organization could name any of its workspaces here. The answer is the
    // one above, so a refusal tells nothing about which check failed.
    let permitted = role_allows_workspace(role_resolver(), pool, user_id, workspace_id)
        .await
        .map_err(|e| {
            warn!(error = %e, "auth: workspace access check failed");
            AuthError("internal error".to_string())
        })?;
    if !permitted {
        warn!(
            user_id = %user_id,
            workspace_id = %workspace_id,
            "auth: user has no access to the workspace"
        );
        return Err(AuthError("vault not found".to_string()));
    }

    Ok(Some(workspace_id.to_string()))
}

// ── API key validation ──────────────────────────────────────────────────

/// Intermediate auth result before conversion to `AuthUser` or `OrgAuthUser`.
struct ApiKeyAuth {
    user_id: String,
    workspace_id: Option<String>,
    /// The key's organization — `Some` only for an org key (`oc_org_*`), which
    /// `OrgAuthUser` requires; `None` for a workspace key.
    organization_id: Option<String>,
    auth_method: String,
}

/// 401 body for any failed `oc_` API-key validation. Deliberately uniform
/// (unknown key, db error, failed recheck all read the same) — the `warn!`
/// logs carry the specific reason.
fn invalid_api_key() -> AuthError {
    AuthError("invalid API key".to_string())
}

/// How the request's bearer token routes authentication.
///
/// **Strict key commit semantics**: an `oc_`-prefixed bearer COMMITS the
/// request to API-key validation. If the key fails to validate — unknown key,
/// database error, failed recheck — the request fails with a hard 401
/// (`invalid API key`); session auth NEVER runs as a fallback. (The historical
/// fallthrough let an invalid org key land on the ambient onprem local session
/// and act as the local admin; org keys exist in every edition, so the commit
/// is unconditional.) Session auth runs only when no `oc_` bearer is present.
#[derive(Debug, PartialEq, Eq)]
enum BearerDisposition<'a> {
    /// `Authorization: Bearer oc_…` of an old key's family: commit to
    /// API-key validation.
    ApiKey(&'a str),
    /// An `oc_` bearer of a family these routes never accept: a
    /// session's token, a managing key, an auth key. A hard 401 with
    /// NO lookup of any kind, and never session auth.
    Refused(Family),
    /// No bearer token, or a non-`oc_` bearer (e.g. a JWT): proceed
    /// to session auth.
    Session,
}

/// Classify the (already extracted) bearer token. See [`BearerDisposition`]
/// for the commit rule this encodes. The family comes from the prefix alone,
/// so the refusal needs no database.
fn classify_bearer(token: Option<&str>) -> BearerDisposition<'_> {
    let Some(token) = token.filter(|t| t.starts_with("oc_")) else {
        return BearerDisposition::Session;
    };
    match Family::of(token) {
        // A session's token reaches the proxy only. A managing key and a
        // device key manage, and an auth key starts sessions, at the API.
        // This gateway refuses all four on every route.
        family @ (Family::Session | Family::Key | Family::AuthKey | Family::DeviceKey) => {
            BearerDisposition::Refused(family)
        }
        // Named one by one, with no catch-all: a family added later does
        // not compile until its place here is decided. `Unknown` cannot
        // arrive, since only an `oc_` bearer gets this far.
        Family::OldOrgKey | Family::OldWorkspaceKey | Family::Unknown => {
            BearerDisposition::ApiKey(token)
        }
    }
}

/// The refusal of a family these routes never accept. The same 401 body as
/// any other bad key. The log names the family, never the token.
fn refuse_family(family: Family) -> AuthError {
    warn!(
        family = family.as_str(),
        "api key auth: this kind of credential is not accepted here"
    );
    invalid_api_key()
}

/// The key half of both extractors, so they can never differ on it.
/// `Ok(None)`: no `oc_` bearer, go on to session auth. `Err`: a hard 401.
/// A family these routes never accept is refused HERE, before the pool is
/// touched.
async fn key_auth(
    pool: &PgPool,
    hasher: &CredentialHasher,
    headers: &HeaderMap,
) -> Result<Option<ApiKeyAuth>, AuthError> {
    match classify_bearer(bearer_token(headers)) {
        BearerDisposition::Session => Ok(None),
        BearerDisposition::Refused(family) => Err(refuse_family(family)),
        BearerDisposition::ApiKey(token) => validate_api_key(pool, hasher, token, headers)
            .await
            .map(Some),
    }
}

/// The bearer token from the `Authorization` header, if one is present.
fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    extract_bearer_token(headers).ok()
}

/// What an old key reaches, once its row is found.
enum KeyScope {
    /// An `oc_org_` key: its organization.
    Organization(String),
    /// An `oc_` key: its one workspace.
    Workspace(String),
}

/// An old key's row.
struct FoundKey {
    user_id: String,
    scope: KeyScope,
    /// What a log line may say about the key: its row's id. Never any part
    /// of the key.
    row_id: String,
}

impl FoundKey {
    /// The `auth_method` label. The part before the `:` is the family, and
    /// nothing after it is ever a piece of the key.
    fn auth_method(&self) -> String {
        let family = match self.scope {
            KeyScope::Organization(_) => "org_api_key",
            KeyScope::Workspace(_) => "api_key",
        };
        format!("{family}:{}", self.row_id)
    }
}

/// Find an old key's row: a `managing_keys` row that holds only the key's
/// hash, found by the HMAC of the whole token. No key is stored as it is,
/// so there is no other place to look.
///
/// A row that is revoked or expired is REFUSED here, and so is a token with
/// no row. A gateway with no pepper finds no row, so every old key is
/// refused: there is no other way in.
async fn find_old_key(
    pool: &PgPool,
    hasher: &CredentialHasher,
    token: &str,
) -> Result<FoundKey, AuthError> {
    let org_shape = token.starts_with("oc_org_");

    if credentials::is_old_key_shape(token) && hasher.can_hash() {
        let candidates = hasher.hash_candidates(token);
        let row = db::find_managing_key_by_hash(pool, &candidates)
            .await
            .map_err(|e| {
                warn!(error = %e, "api key auth: db error");
                invalid_api_key()
            })?;
        if let Some(row) = row {
            // The lookup was by hash already. Compared again in constant
            // time, so the answer never rests on the index alone.
            let Some(matched) = hasher.matches(token, &row.secret_hash) else {
                warn!(key_id = %row.id, "api key auth: stored hash does not match");
                return Err(invalid_api_key());
            };
            if row.revoked {
                warn!(key_id = %row.id, "api key auth: key is revoked");
                return Err(invalid_api_key());
            }
            if credentials::is_expired(row.expires_at_ms, credentials::now_ms()) {
                warn!(key_id = %row.id, "api key auth: key is expired");
                return Err(invalid_api_key());
            }
            let scope = if org_shape {
                KeyScope::Organization(row.organization_id.clone())
            } else {
                // A moved `oc_` key reaches the one workspace it reached
                // before, and only while that workspace is in the key's
                // own organization.
                let Some(workspace_id) = row.legacy_workspace_id.clone() else {
                    warn!(key_id = %row.id, "api key auth: moved key names no workspace");
                    return Err(invalid_api_key());
                };
                let in_org = db::verify_workspace_in_org(pool, &workspace_id, &row.organization_id)
                    .await
                    .map_err(|e| {
                        warn!(error = %e, "api key auth: workspace verification failed");
                        invalid_api_key()
                    })?;
                if !in_org {
                    warn!(
                        key_id = %row.id,
                        workspace_id = %workspace_id,
                        "api key auth: moved key's workspace is not in its organization"
                    );
                    return Err(invalid_api_key());
                }
                KeyScope::Workspace(workspace_id)
            };
            if matched == PepperMatch::Old {
                if let Some(current) = hasher.hash(token) {
                    let (pool, id, old) = (pool.clone(), row.id.clone(), row.secret_hash.clone());
                    tokio::spawn(async move {
                        if let Err(e) = db::rehash_managing_key(&pool, &id, &old, &current).await {
                            warn!(key_id = %id, error = %e, "could not rehash key");
                        }
                    });
                }
            }
            return Ok(FoundKey {
                user_id: row.user_id,
                scope,
                row_id: row.id,
            });
        }
    }

    // No row answers to this token: it is not the old shape, this gateway
    // has no pepper to hash it with, or no key with this hash is stored.
    if org_shape {
        warn!("org api key auth: unknown key");
    } else {
        warn!("api key auth: unknown key");
    }
    Err(invalid_api_key())
}

/// Validate an old `oc_` API key (workspace or org-scoped), found by its
/// hashed row ([`find_old_key`]). The liveness and role checks
/// are the same for both.
///
/// Runs only once `classify_bearer` has committed the request to key auth:
/// every failure returns the hard `invalid API key` 401 and never falls
/// through to session auth.
///
/// For org keys without an `X-Workspace-Id` header (an empty value counts as
/// absent), returns `Ok` with `workspace_id: None` — a VALID key with a missing
/// workspace; the caller decides whether that is an error (`AuthUser` requires a
/// workspace, `OrgAuthUser` does not). The role rechecks run only where a
/// resolver is installed (see [`install_role_resolver`]).
async fn validate_api_key(
    pool: &PgPool,
    hasher: &CredentialHasher,
    token: &str,
    headers: &HeaderMap,
) -> Result<ApiKeyAuth, AuthError> {
    let found = find_old_key(pool, hasher, token).await?;
    let auth_method = found.auth_method();

    // Org key (oc_org_*)
    if let KeyScope::Organization(organization_id) = &found.scope {
        let org_key = db::OrgApiKeyRow {
            user_id: found.user_id.clone(),
            organization_id: organization_id.clone(),
        };

        // LIVENESS — every edition: the key authenticates only while its user
        // is still an ACTIVE member of the key's org, so suspension or removal
        // kills the key immediately.
        let is_active =
            db::user_is_active_org_member(pool, &org_key.user_id, &org_key.organization_id)
                .await
                .map_err(|e| {
                    warn!(error = %e, "org api key auth: membership check failed");
                    invalid_api_key()
                })?;
        if !is_active {
            warn!(
                user_id = %org_key.user_id,
                org_id = %org_key.organization_id,
                "org api key auth: user is no longer an active org member"
            );
            return Err(invalid_api_key());
        }

        // ROLE, where a resolver is installed: org keys are an admin
        // capability, so re-check the user still holds admin/owner in the org
        // and the key stops working after a demotion. Without one, every
        // active member of the org is trusted.
        if let Some(resolver) = ROLE_RESOLVER.get() {
            let is_admin = resolver
                .user_is_org_admin(pool, &org_key.user_id, &org_key.organization_id)
                .await
                .map_err(|e| {
                    warn!(error = %e, "org api key auth: admin check failed");
                    invalid_api_key()
                })?;
            if !is_admin {
                warn!(
                    user_id = %org_key.user_id,
                    org_id = %org_key.organization_id,
                    "org api key auth: user no longer admin/owner"
                );
                return Err(invalid_api_key());
            }
        }

        // An empty `X-Workspace-Id` value counts as absent — mirrors
        // `optional_workspace_header`. Rename compat (temporary): the legacy
        // X-Project-Id fills absence only; `verify_workspace_in_org` below
        // fences the aliased value exactly like a canonical one.
        let header_workspace_id = headers
            .get("x-workspace-id")
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
            .or_else(|| common::compat::legacy_workspace_header(headers));

        if let Some(workspace_id) = header_workspace_id {
            let in_org = db::verify_workspace_in_org(pool, workspace_id, &org_key.organization_id)
                .await
                .map_err(|e| {
                    warn!(
                        error = %e,
                        "org api key auth: workspace verification failed"
                    );
                    invalid_api_key()
                })?;
            // An org key acts as its person, so it never reaches a vault that
            // person cannot use. The same one answer as any refusal.
            let usable = in_org
                && db::user_can_access_workspace(pool, &org_key.user_id, workspace_id)
                    .await
                    .map_err(|e| {
                        warn!(
                            error = %e,
                            "org api key auth: workspace verification failed"
                        );
                        invalid_api_key()
                    })?;

            if !usable {
                warn!(
                    org_id = %org_key.organization_id,
                    workspace_id = %workspace_id,
                    "org api key auth: workspace is not one this key may use"
                );
                return Err(invalid_api_key());
            }

            return Ok(ApiKeyAuth {
                user_id: org_key.user_id,
                workspace_id: Some(workspace_id.to_string()),
                organization_id: Some(org_key.organization_id),
                auth_method,
            });
        }

        // No X-Workspace-Id header — the key is valid; return auth with no
        // workspace. The caller (AuthUser vs OrgAuthUser extractor) decides
        // whether to reject or accept based on its workspace requirement.
        return Ok(ApiKeyAuth {
            user_id: org_key.user_id,
            workspace_id: None,
            organization_id: Some(org_key.organization_id),
            auth_method,
        });
    }

    // Workspace key (oc_*)
    let KeyScope::Workspace(workspace_id) = found.scope else {
        return Err(invalid_api_key());
    };
    let api_key = db::ApiKeyRow {
        user_id: found.user_id,
        workspace_id,
    };

    // LIVENESS — every edition: the key authenticates only while its user is
    // still an ACTIVE member of the workspace's org, so suspension or removal
    // kills the key immediately.
    let is_active = db::user_can_access_workspace(pool, &api_key.user_id, &api_key.workspace_id)
        .await
        .map_err(|e| {
            warn!(error = %e, "api key auth: membership check failed");
            invalid_api_key()
        })?;
    if !is_active {
        warn!(
            user_id = %api_key.user_id,
            workspace_id = %api_key.workspace_id,
            "api key auth: user is no longer an active member of the workspace's org"
        );
        return Err(invalid_api_key());
    }

    // ROLE, where a resolver is installed: the user must still hold
    // per-workspace access. Closes the gap where a key keeps working after
    // the user is demoted or the workspace is unshared. Mirrors the web's
    // `canAccessWorkspaceAsUser`, which no-ops where no resolver is wired.
    if let Some(resolver) = ROLE_RESOLVER.get() {
        let can_access = resolver
            .user_can_manage_workspace(pool, &api_key.user_id, &api_key.workspace_id)
            .await
            .map_err(|e| {
                warn!(error = %e, "api key auth: access check failed");
                invalid_api_key()
            })?;
        if !can_access {
            warn!(
                user_id = %api_key.user_id,
                workspace_id = %api_key.workspace_id,
                "api key auth: user no longer has access to workspace"
            );
            return Err(invalid_api_key());
        }
    }

    Ok(ApiKeyAuth {
        user_id: api_key.user_id,
        workspace_id: Some(api_key.workspace_id),
        organization_id: None,
        auth_method,
    })
}

// ── Session validation ───────────────────────────────────────────────────

/// A validated session: the internal user ID plus the method label reported in
/// `auth_method`.
struct SessionAuth {
    user_id: String,
    auth_method: &'static str,
}

/// The session-check seam. The composition root installs one when the build
/// carries one; without it the self-hosted session cookie arm serves.
#[async_trait::async_trait]
pub trait SessionValidator: Send + Sync {
    /// Validate the request's session credential, returning the user ID.
    async fn validate(&self, pool: &PgPool, headers: &HeaderMap) -> Result<String, AuthError>;
    /// The label reported as `auth_method`.
    fn method(&self) -> &'static str;
}

static SESSION_VALIDATOR: OnceLock<Box<dyn SessionValidator>> = OnceLock::new();

/// Install the session validator. Called once at startup by the
/// composition root; a second call is a startup-order bug and panics.
pub fn install_session_validator(validator: Box<dyn SessionValidator>) {
    if SESSION_VALIDATOR.set(validator).is_err() {
        panic!("session validator installed twice");
    }
}

/// Validate an incoming browser request: the installed session validator
/// when present, otherwise the self-hosted session
/// cookie. There is no unauthenticated arm — a request without a valid
/// credential is anonymous.
async fn validate_session(pool: &PgPool, headers: &HeaderMap) -> Result<SessionAuth, AuthError> {
    if let Some(validator) = SESSION_VALIDATOR.get() {
        return Ok(SessionAuth {
            user_id: validator.validate(pool, headers).await?,
            auth_method: validator.method(),
        });
    }
    Ok(SessionAuth {
        user_id: validate_session_cookie(pool, headers).await?,
        auth_method: "session",
    })
}

// ── Session mode (better-auth cookie) ────────────────────────────────────

/// The cookie names the self-hosted identity layer issues, most specific
/// first: browsers get the `__Secure-` variant on HTTPS deployments and the
/// bare name otherwise, so both have to be accepted.
///
/// Mirrors `packages/api/src/lib/better-auth-contract.ts`. This process can't
/// import it, so the strings are pinned there and here, and the e2e suite
/// asserts the two agree by sending a cookie the API itself minted.
const SESSION_COOKIE_NAMES: [&str; 2] = [
    "__Secure-better-auth.session_token",
    "better-auth.session_token",
];

/// A base64 SHA-256 HMAC is always 44 characters ending in one `=`. Checking
/// that first rejects malformed cookies before any crypto or database work.
const SIGNATURE_LEN: usize = 44;

/// Split a signed cookie value into its token and signature.
///
/// The value is `<token>.<base64 signature>`, percent-encoded as a whole (the
/// signature's `+`, `/` and `=` do not survive a cookie otherwise). The token
/// is alphanumeric, so the last `.` is unambiguously the separator.
fn split_signed_cookie(value: &str) -> Option<(String, String)> {
    let decoded = percent_encoding::percent_decode_str(value)
        .decode_utf8()
        .ok()?;
    let (token, signature) = decoded.rsplit_once('.')?;
    if token.is_empty() || signature.len() != SIGNATURE_LEN || !signature.ends_with('=') {
        return None;
    }
    Some((token.to_string(), signature.to_string()))
}

/// Verify the cookie's signature and return the session token it carries.
///
/// The signature is HMAC-SHA256 over the token alone, keyed with the raw
/// bytes of the shared secret — the format the identity layer produces. The
/// token is high-entropy and looked up in the database anyway, so this check
/// is defence in depth: it discards forgeries before they reach Postgres.
fn verify_signed_session_cookie(cookie_header: &str, secret: &str) -> Option<String> {
    // Try each name through to a usable split: a stale or truncated cookie
    // under the first name must not mask a good one under the second.
    let (token, signature) = SESSION_COOKIE_NAMES
        .iter()
        .find_map(|name| parse_cookie(cookie_header, name).and_then(split_signed_cookie))?;

    let expected = base64::engine::general_purpose::STANDARD
        .decode(&signature)
        .ok()?;

    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    hmac::verify(&key, token.as_bytes(), &expected).ok()?;

    Some(token)
}

/// Validate a self-hosted browser session and return the internal user ID.
async fn validate_session_cookie(pool: &PgPool, headers: &HeaderMap) -> Result<String, AuthError> {
    let cookie_header = headers
        .get(hyper::header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| {
            warn!("session auth: no cookie header");
            AuthError("missing cookie".to_string())
        })?;

    let secret = better_auth_secret().ok_or_else(|| {
        // Generic body — the config detail stays in the log, not the response.
        warn!("session auth: BETTER_AUTH_SECRET not set");
        AuthError("authentication unavailable".to_string())
    })?;

    let token = verify_signed_session_cookie(cookie_header, secret).ok_or_else(|| {
        warn!("session auth: no valid session cookie");
        AuthError("invalid session token".to_string())
    })?;

    let user = db::find_user_by_session_token(pool, &token)
        .await
        .map_err(|e| {
            warn!(error = %e, "session auth: db error");
            AuthError("internal error".to_string())
        })?
        .ok_or_else(|| {
            // Signed by us, but the row is gone or past its expiry — a signed
            // out, revoked or stale session.
            warn!("session auth: no live session for token");
            AuthError("session expired".to_string())
        })?;

    Ok(user.id)
}

// ── The API as a caller ──────────────────────────────────────────────────

/// The header the API presents the shared secret in. The same name the
/// gateway uses toward the API's own internal routes.
pub const INTERNAL_SECRET_HEADER: &str = "x-gateway-secret";

fn internal_secret() -> Option<&'static str> {
    static SECRET: OnceLock<Option<String>> = OnceLock::new();
    SECRET
        .get_or_init(|| std::env::var("GATEWAY_INTERNAL_SECRET").ok())
        .as_deref()
}

/// The shortest `GATEWAY_INTERNAL_SECRET` the door for the API accepts. A
/// shorter one is treated as not set. Every tool that makes the secret makes
/// one of 44 characters or more, so only a value typed by hand falls under it.
pub const INTERNAL_SECRET_MIN_LENGTH: usize = 32;

/// What the configured secret is good for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InternalSecretState {
    /// Not set, or blank.
    Unset,
    /// Set, and shorter than [`INTERNAL_SECRET_MIN_LENGTH`].
    TooShort,
    /// Long enough to open the door.
    Usable,
}

/// Judge a configured value. Whitespace around it does not count, and the
/// length is counted as the API counts it (`String.length`), so the two sides
/// agree on what "32 characters" means.
pub fn internal_secret_state(configured: Option<&str>) -> InternalSecretState {
    let value = configured.map(str::trim).unwrap_or_default();
    if value.is_empty() {
        InternalSecretState::Unset
    } else if value.encode_utf16().count() < INTERNAL_SECRET_MIN_LENGTH {
        InternalSecretState::TooShort
    } else {
        InternalSecretState::Usable
    }
}

/// Say once, at start, that the door for the API is shut because the secret
/// is too short. An operator who typed a short value must be able to see why
/// a flush goes the slow way. Never the value or its length.
pub fn warn_if_internal_secret_too_short() {
    if let Some(line) = internal_secret_warning(internal_secret()) {
        warn!("{line}");
    }
}

fn internal_secret_warning(configured: Option<&str>) -> Option<String> {
    (internal_secret_state(configured) == InternalSecretState::TooShort).then(|| {
        format!(
            "GATEWAY_INTERNAL_SECRET is shorter than {INTERNAL_SECRET_MIN_LENGTH} characters: \
             the api cannot flush this gateway's cache through /internal/cache/invalidate \
             until it is longer. Give the api and the gateway the same value. \
             Generate one with: head -c 32 /dev/urandom | base64"
        )
    })
}

/// Whether `provided` is the shared secret. No secret configured, a blank
/// one, or one shorter than [`INTERNAL_SECRET_MIN_LENGTH`] matches nothing:
/// the door stays shut. The two values are compared as
/// HMAC tags, so the compare takes the same time wherever they differ and
/// whatever their lengths.
fn is_internal_secret(expected: Option<&str>, provided: Option<&str>) -> bool {
    let (Some(expected), Some(provided)) = (expected.map(str::trim), provided) else {
        return false;
    };
    if internal_secret_state(Some(expected)) != InternalSecretState::Usable {
        return false;
    }
    let key = hmac::Key::new(hmac::HMAC_SHA256, b"onecli/internal-caller");
    let tag = hmac::sign(&key, expected.as_bytes());
    hmac::verify(&key, provided.as_bytes(), tag.as_ref()).is_ok()
}

/// The API itself, proven by `GATEWAY_INTERNAL_SECRET` in
/// [`INTERNAL_SECRET_HEADER`]. Not a person and not an agent: a route that
/// takes this takes no key, no session and no session token, and reads none.
/// The secret proves the caller only. What it may act on comes from the
/// request, which the API fills from a scope it already checked.
pub struct InternalCaller;

impl FromRequestParts<GatewayState> for InternalCaller {
    type Rejection = AuthError;

    async fn from_request_parts(
        parts: &mut Parts,
        _state: &GatewayState,
    ) -> Result<Self, Self::Rejection> {
        let provided = parts
            .headers
            .get(INTERNAL_SECRET_HEADER)
            .and_then(|value| value.to_str().ok());
        if is_internal_secret(internal_secret(), provided) {
            Ok(Self)
        } else {
            // Never the value, and not whether one was sent.
            warn!("internal auth: refused");
            Err(AuthError("unauthorized".to_string()))
        }
    }
}

/// Whether `user_id` may act on `workspace_id` right now, for a route the
/// API calls in a person's name ([`InternalCaller`]) and for the person
/// behind an agent session ([`starter_may_use_vault`]).
///
/// The API's secret proves the API. It does not prove the person, so the
/// gateway asks for itself on every call, with the two checks a workspace key
/// passes in `validate_api_key`: LIVENESS (an active member of the
/// workspace's organization) and then ROLE, where a resolver is installed.
/// A removed or suspended member, a workspace of another organization and a
/// workspace that does not exist all answer `false`. An error is the
/// caller's to refuse: it is never a yes.
pub async fn person_may_use_workspace(
    pool: &PgPool,
    user_id: &str,
    workspace_id: &str,
) -> anyhow::Result<bool> {
    if !db::user_can_access_workspace(pool, user_id, workspace_id).await? {
        return Ok(false);
    }
    role_allows_workspace(role_resolver(), pool, user_id, workspace_id).await
}

/// Whether what started `session` may use the session's vault right now.
/// The one place the gateway decides a starter's reach, and the twin of the
/// API's `starterMayUseVault`. It is asked on every new connection of the
/// session, on every cache miss, and by the open-connection and
/// held-request watches. Inside an open tunnel the cached answer holds
/// until a flush, at most 60 seconds.
///
/// It takes the session as the lookup read it, never a starter and a vault
/// apart: a machine is tied to its vault by that lookup, so the two cannot
/// be paired any other way. A machine reaches its vault while it is not
/// paused, with no query. A person's device reaches what its person can use
/// now, while it is not paused (a device paused before devices could no
/// longer be paused). A person is asked as for any call made in their
/// name. An error is the caller's to refuse: it is never a yes.
pub async fn starter_may_use_vault(
    pool: &PgPool,
    session: &db::SessionRow,
) -> anyhow::Result<bool> {
    match &session.starter {
        db::Starter::Machine { paused, .. } => Ok(!paused),
        db::Starter::Device { paused: true, .. } => Ok(false),
        db::Starter::Device { user_id, .. } | db::Starter::Person { user_id } => {
            person_may_use_workspace(pool, user_id, &session.workspace_id).await
        }
    }
}

// ── Helpers ──────────────────────────────────────────────────────────────

/// Extract the bearer token from the `Authorization` header.
/// The `Bearer` scheme is case-insensitive per RFC 6750.
/// Public: an installed session validator reads the same header the shared
/// arms do.
pub fn extract_bearer_token(headers: &HeaderMap) -> Result<&str, AuthError> {
    let auth_header = headers
        .get(hyper::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| AuthError("missing authorization header".to_string()))?;

    if auth_header.len() < 7 || !auth_header[..7].eq_ignore_ascii_case("bearer ") {
        return Err(AuthError("invalid authorization scheme".to_string()));
    }

    Ok(&auth_header[7..])
}

/// Parse a specific cookie value from a Cookie header string.
fn parse_cookie<'a>(cookie_header: &'a str, name: &str) -> Option<&'a str> {
    cookie_header.split(';').find_map(|pair| {
        let pair = pair.trim();
        let (key, value) = pair.split_once('=')?;
        if key.trim() == name {
            Some(value.trim())
        } else {
            None
        }
    })
}

// ── Tests ────────────────────────────────────────────────────────────────

#[cfg(test)]
mod key_pg_tests;

#[cfg(test)]
mod tests {
    use super::*;

    // A cookie value in the exact shape the identity layer issues:
    // `<token>.<base64 HMAC-SHA256 of the token>`, percent-encoded. The e2e
    // suite proves the real library agrees; these pin the parsing and the
    // verification against a known-good value.
    const FIXTURE_SECRET: &str = "gateway-session-fixture-secret-0123456789";
    const FIXTURE_TOKEN: &str = "abcdefghijklmnopqrstuvwxyz012345";
    const FIXTURE_COOKIE: &str =
        "abcdefghijklmnopqrstuvwxyz012345.z9I8tEiX%2BAIXeqzoVvf07Qzt6xNExqUqR%2FzEmTaeaAU%3D";

    #[test]
    fn verifies_a_signed_session_cookie_under_both_names() {
        // The names are spelled out rather than read from SESSION_COOKIE_NAMES
        // on purpose: iterating the constant would make this test's input
        // change with the constant, so a wrong name would still pass. These
        // literals are the contract the TypeScript side issues against.
        for name in [
            "__Secure-better-auth.session_token",
            "better-auth.session_token",
        ] {
            let header = format!("other=x; {name}={FIXTURE_COOKIE}; path=/");
            assert_eq!(
                verify_signed_session_cookie(&header, FIXTURE_SECRET).as_deref(),
                Some(FIXTURE_TOKEN),
                "cookie name {name}"
            );
        }
    }

    #[test]
    fn the_session_secret_is_picked_by_the_rule_the_api_signs_with() {
        // The twin of `sessionSecret` in packages/api/src/lib/session-secret.ts:
        // the API signs session cookies with what it picks, and this side
        // checks them with what it picks, so the two must agree case by case.
        let s = |v: &str| Some(v.to_string());
        let primary = "primary-session-secret";
        let fallback = "fallback-session-secret";

        // BETTER_AUTH_SECRET first.
        assert_eq!(
            pick_session_secret(s(primary), s(fallback)).as_deref(),
            Some(primary)
        );
        // AUTH_SECRET when BETTER_AUTH_SECRET is unset, empty or only spaces:
        // an env file can hold an empty `BETTER_AUTH_SECRET=` line.
        for better_auth in [None, s(""), s("   ")] {
            assert_eq!(
                pick_session_secret(better_auth.clone(), s(fallback)).as_deref(),
                Some(fallback),
                "BETTER_AUTH_SECRET = {better_auth:?}"
            );
        }
        // Nothing when neither holds anything but spaces.
        assert_eq!(pick_session_secret(s(" "), None), None);
        assert_eq!(pick_session_secret(None, s("")), None);
        assert_eq!(pick_session_secret(None, None), None);
        // The value exactly as set: these are the bytes the HMAC is keyed with.
        assert_eq!(
            pick_session_secret(s(" spaced "), None).as_deref(),
            Some(" spaced ")
        );
    }

    #[test]
    fn rejects_a_cookie_signed_with_another_secret() {
        let header = format!("better-auth.session_token={FIXTURE_COOKIE}");
        assert_eq!(
            verify_signed_session_cookie(&header, "a-different-secret"),
            None
        );
    }

    #[test]
    fn rejects_a_tampered_token() {
        // Same signature, one character of the token changed: the signature
        // covers the token, so this must not verify.
        let tampered = FIXTURE_COOKIE.replacen("abcdefgh", "abcdefgX", 1);
        let header = format!("better-auth.session_token={tampered}");
        assert_eq!(verify_signed_session_cookie(&header, FIXTURE_SECRET), None);
    }

    #[test]
    fn rejects_an_unsigned_or_malformed_cookie() {
        for value in [
            FIXTURE_TOKEN, // bare token, no signature
            "no-dot-at-all",
            ".onlyasignature",
            "token.tooshort=",
        ] {
            let header = format!("better-auth.session_token={value}");
            assert_eq!(
                verify_signed_session_cookie(&header, FIXTURE_SECRET),
                None,
                "value {value:?}"
            );
        }
    }

    #[test]
    fn rejects_signatures_that_are_not_a_sha256_hmac() {
        // Shape is checked before any base64 or HMAC work, so a cookie whose
        // signature could not possibly be one is discarded cheaply — the
        // parser must not hand such values on.
        for signature in [
            "short=",                                         // too short
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", // too long
            "z9I8tEiXAAIXeqzoVvf07Qzt6xNExqUqRAzEmTaeaAUx",   // right length, unpadded
        ] {
            assert_eq!(
                split_signed_cookie(&format!("{FIXTURE_TOKEN}.{signature}")),
                None,
                "signature {signature:?}"
            );
        }
    }

    #[test]
    fn splits_at_the_last_dot_after_percent_decoding() {
        // The signature reaches the wire percent-encoded (base64 contains
        // characters cookies cannot carry), so decoding has to happen before
        // the HMAC comparison — and the separator is the LAST dot.
        let (token, signature) = split_signed_cookie(FIXTURE_COOKIE).expect("splits");
        assert_eq!(token, FIXTURE_TOKEN);
        assert!(
            signature.ends_with('='),
            "signature was not decoded: {signature}"
        );
        assert_eq!(signature.len(), SIGNATURE_LEN);
    }

    #[test]
    fn parse_cookie_finds_value() {
        let header = "other=abc; better-auth.session_token=tok.sig; path=/";
        assert_eq!(
            parse_cookie(header, "better-auth.session_token"),
            Some("tok.sig")
        );
    }

    #[test]
    fn parse_cookie_missing() {
        let header = "other=abc; foo=bar";
        assert_eq!(parse_cookie(header, "better-auth.session_token"), None);
    }

    #[test]
    fn parse_cookie_empty() {
        assert_eq!(parse_cookie("", "better-auth.session_token"), None);
    }

    #[test]
    fn extract_bearer_valid() {
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "Bearer eyJhbGciOi...".parse().unwrap());
        assert_eq!(extract_bearer_token(&headers).unwrap(), "eyJhbGciOi...");
    }

    #[test]
    fn extract_bearer_lowercase() {
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "bearer mytoken".parse().unwrap());
        assert_eq!(extract_bearer_token(&headers).unwrap(), "mytoken");
    }

    #[test]
    fn extract_bearer_mixed_case() {
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "BEARER mytoken".parse().unwrap());
        assert_eq!(extract_bearer_token(&headers).unwrap(), "mytoken");
    }

    #[test]
    fn extract_bearer_missing_header() {
        let headers = HeaderMap::new();
        assert!(extract_bearer_token(&headers).is_err());
    }

    #[test]
    fn extract_bearer_wrong_scheme() {
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "Basic abc123".parse().unwrap());
        assert!(extract_bearer_token(&headers).is_err());
    }

    // The header-less session arm, both answers pinned: without the fallback
    // it refuses (never a silent default); with it, the caller's default
    // workspace. A validated header wins either way.
    #[test]
    fn session_workspace_resolution_per_answer() {
        assert_eq!(
            session_workspace_resolution(Some("p1".into()), false),
            SessionWorkspaceResolution::Workspace("p1".into())
        );
        assert_eq!(
            session_workspace_resolution(Some("p1".into()), true),
            SessionWorkspaceResolution::Workspace("p1".into())
        );
        assert_eq!(
            session_workspace_resolution(None, false),
            SessionWorkspaceResolution::RequireHeader
        );
        assert_eq!(
            session_workspace_resolution(None, true),
            SessionWorkspaceResolution::DefaultFallback
        );
    }

    // Nothing installed: fail closed. This test process never installs the
    // answer, so the read sees the unwired default.
    #[test]
    fn unwired_fallback_requires_the_header() {
        assert!(!default_workspace_fallback());
        assert_eq!(
            session_workspace_resolution(None, default_workspace_fallback()),
            SessionWorkspaceResolution::RequireHeader
        );
    }

    // ── Strict key commit semantics (`classify_bearer`) ──────────────────
    //
    // An `oc_` bearer must COMMIT the request to key auth: on validation
    // failure the extractors return the hard 401 and never reach session
    // auth. These tests pin the dispatch; the hard-401 propagation is the
    // `?` on `validate_api_key` in both extractors.

    #[test]
    fn oc_bearer_commits_to_api_key_auth() {
        assert_eq!(
            classify_bearer(Some("oc_abc123")),
            BearerDisposition::ApiKey("oc_abc123")
        );
        assert_eq!(
            classify_bearer(Some("oc_org_abc123")),
            BearerDisposition::ApiKey("oc_org_abc123")
        );
    }

    /// These four families are refused from the prefix alone.
    /// Never key validation (no lookup), and never session auth.
    #[test]
    fn new_family_bearers_are_refused_not_validated_and_not_sessions() {
        let body = "0".repeat(43);
        for (token, family) in [
            (format!("oc_agent_abcdefgh2345_{body}"), Family::Session),
            (format!("oc_key_abcdefgh2345_{body}"), Family::Key),
            (format!("oc_auth_abcdefgh2345_{body}"), Family::AuthKey),
            (format!("oc_device_abcdefgh2345_{body}"), Family::DeviceKey),
            // By prefix, whatever follows it.
            ("oc_agent_".to_string(), Family::Session),
            ("oc_key_".to_string(), Family::Key),
            ("oc_auth_".to_string(), Family::AuthKey),
            ("oc_device_".to_string(), Family::DeviceKey),
        ] {
            assert_eq!(
                classify_bearer(Some(&token)),
                BearerDisposition::Refused(family),
                "{}",
                family.as_str()
            );
        }
        // A token of an unknown prefix is not an `oc_` bearer at all:
        // session auth, where it fails as a bad session. It is never a key.
        assert_eq!(
            classify_bearer(Some("not-a-onecli-token")),
            BearerDisposition::Session
        );
    }

    /// The refusal is the same 401 body as any other bad key.
    #[test]
    fn a_refused_family_reads_like_any_invalid_key() {
        for family in [
            Family::Session,
            Family::Key,
            Family::AuthKey,
            Family::DeviceKey,
        ] {
            assert_eq!(refuse_family(family).0, invalid_api_key().0);
        }
    }

    /// The API's door: only the exact secret opens it, and no secret at all
    /// opens nothing.
    #[test]
    fn only_the_exact_internal_secret_is_accepted() {
        // Built here, exactly at the floor's length, and every near miss
        // is made from it: no key-shaped literal sits in this file.
        let built = "ab".repeat(INTERNAL_SECRET_MIN_LENGTH / 2);
        let secret = built.as_str();
        assert_eq!(secret.len(), INTERNAL_SECRET_MIN_LENGTH);
        assert!(is_internal_secret(Some(secret), Some(secret)));
        // What the env holds may carry whitespace a header cannot.
        let padded = format!(" {secret}\n");
        assert!(is_internal_secret(Some(&padded), Some(secret)));
        let one_short = &secret[..secret.len() - 1];
        let one_long = format!("{secret}g");
        let other_case = format!("A{}", &secret[1..]);
        let led_by_a_space = format!(" {secret}");
        let as_a_bearer = format!("Bearer {secret}");
        for provided in [
            None,
            Some(""),
            Some(one_short),
            Some(one_long.as_str()),
            Some(other_case.as_str()),
            Some(led_by_a_space.as_str()),
            Some(as_a_bearer.as_str()),
        ] {
            assert!(!is_internal_secret(Some(secret), provided), "{provided:?}");
        }
        // Not configured, or blank: nothing matches, not even nothing.
        for expected in [None, Some(""), Some("   "), Some("\n")] {
            for provided in [None, Some(""), Some("   "), Some(secret)] {
                assert!(
                    !is_internal_secret(expected, provided),
                    "{expected:?} {provided:?}"
                );
            }
        }
    }

    /// The floor: a configured secret under 32 characters opens nothing,
    /// not even for a caller who presents that exact value.
    #[test]
    fn a_secret_shorter_than_the_floor_keeps_the_door_shut() {
        let short = "s".repeat(INTERNAL_SECRET_MIN_LENGTH - 1);
        let enough = "s".repeat(INTERNAL_SECRET_MIN_LENGTH);
        assert!(!is_internal_secret(Some(&short), Some(&short)));
        assert!(is_internal_secret(Some(&enough), Some(&enough)));
        // Whitespace around the configured value does not count toward it.
        let padded = format!("  {short}  \n");
        assert!(!is_internal_secret(Some(&padded), Some(&short)));
        assert!(!is_internal_secret(Some(&padded), Some(padded.trim_end())));

        assert_eq!(internal_secret_state(None), InternalSecretState::Unset);
        assert_eq!(
            internal_secret_state(Some(" \n")),
            InternalSecretState::Unset
        );
        assert_eq!(
            internal_secret_state(Some(&short)),
            InternalSecretState::TooShort
        );
        assert_eq!(
            internal_secret_state(Some(&padded)),
            InternalSecretState::TooShort
        );
        assert_eq!(
            internal_secret_state(Some(&enough)),
            InternalSecretState::Usable
        );
        // Counted as the API counts it: this is 16 characters to Rust and
        // 32 to `String.length`.
        let wide = "\u{1F511}".repeat(16);
        assert_eq!(
            internal_secret_state(Some(&wide)),
            InternalSecretState::Usable
        );
    }

    /// The start warning: only for a value that is set and too short, and it
    /// names the setting and the floor, never the value or its length.
    #[test]
    fn the_short_secret_warning_names_the_setting_and_never_the_value() {
        let short = "hand-typed-secret-31-characters";
        assert_eq!(short.len(), 31);
        let line = internal_secret_warning(Some(short)).expect("a short secret warns");
        assert!(line.contains("GATEWAY_INTERNAL_SECRET"), "{line}");
        assert!(line.contains("shorter than 32 characters"), "{line}");
        assert!(!line.contains(short), "{line}");
        assert!(!line.contains("hand-typed"), "{line}");
        assert!(!line.contains("31"), "{line}");
        // Nothing to say when it is not set, or long enough.
        assert_eq!(internal_secret_warning(None), None);
        assert_eq!(internal_secret_warning(Some("   ")), None);
        assert_eq!(
            internal_secret_warning(Some("internal-secret-0123456789abcdef")),
            None
        );
    }

    /// What a log line may say about a key: its family and its row's id.
    /// The reader of this label (the organization connection route) uses
    /// the typed `workspace_key` field instead.
    #[test]
    fn the_auth_method_label_holds_a_family_and_a_row_id() {
        let found = |scope, row_id: &str| FoundKey {
            user_id: "u".to_string(),
            scope,
            row_id: row_id.to_string(),
        };
        let (ws, org) = (
            || KeyScope::Workspace("w".to_string()),
            || KeyScope::Organization("o".to_string()),
        );
        assert_eq!(found(ws(), "row-1").auth_method(), "api_key:row-1");
        assert_eq!(found(org(), "row-2").auth_method(), "org_api_key:row-2");
    }

    #[test]
    fn non_oc_bearer_goes_to_session_auth() {
        // A JWT rides the same header, so it must reach session auth.
        assert_eq!(
            classify_bearer(Some("eyJhbGciOiJSUzI1NiJ9.x.y")),
            BearerDisposition::Session
        );
        assert_eq!(classify_bearer(Some("")), BearerDisposition::Session);
        assert_eq!(classify_bearer(None), BearerDisposition::Session);
    }

    #[test]
    fn oc_prefix_is_exact_not_fuzzy() {
        // Only the literal `oc_` prefix commits; look-alikes go to session
        // auth (and fail there as invalid JWTs/cookies).
        assert_eq!(classify_bearer(Some("OC_ABC")), BearerDisposition::Session);
        assert_eq!(classify_bearer(Some("oc-abc")), BearerDisposition::Session);
    }

    #[test]
    fn bearer_scheme_is_case_insensitive_for_key_commit() {
        for scheme in ["Bearer", "bearer", "BEARER"] {
            let mut headers = HeaderMap::new();
            headers.insert("authorization", format!("{scheme} oc_abc").parse().unwrap());
            assert_eq!(
                classify_bearer(bearer_token(&headers)),
                BearerDisposition::ApiKey("oc_abc")
            );
        }
    }

    #[test]
    fn non_bearer_scheme_never_commits_to_key_auth() {
        let mut headers = HeaderMap::new();
        headers.insert("authorization", "Basic oc_abc".parse().unwrap());
        assert_eq!(
            classify_bearer(bearer_token(&headers)),
            BearerDisposition::Session
        );
        assert_eq!(
            classify_bearer(bearer_token(&HeaderMap::new())),
            BearerDisposition::Session
        );
    }

    #[test]
    fn invalid_api_key_body_is_generic() {
        // Clients depend on this exact user-actionable body — pin it.
        assert_eq!(invalid_api_key().0, "invalid API key");
    }

    /// A resolver with fixed answers. `fail` makes both checks error.
    struct FixedResolver {
        allows: bool,
        pick: Option<&'static str>,
        fail: bool,
    }

    #[async_trait::async_trait]
    impl RoleCheck for FixedResolver {
        async fn user_is_org_admin(&self, _: &PgPool, _: &str, _: &str) -> anyhow::Result<bool> {
            Ok(false)
        }
        async fn user_can_manage_workspace(
            &self,
            _: &PgPool,
            _: &str,
            _: &str,
        ) -> anyhow::Result<bool> {
            if self.fail {
                anyhow::bail!("resolver down");
            }
            Ok(self.allows)
        }
        async fn default_workspace_for_user(
            &self,
            _: &PgPool,
            _: &str,
        ) -> anyhow::Result<Option<String>> {
            if self.fail {
                anyhow::bail!("resolver down");
            }
            Ok(self.pick.map(str::to_string))
        }
    }

    /// A pool that reaches no database: any query through it fails fast. A
    /// resolver arm that answers without the database never touches it.
    fn unreachable_pool() -> PgPool {
        sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(std::time::Duration::from_millis(200))
            .connect_lazy("postgres://unused:unused@127.0.0.1:9/unused")
            .expect("lazy pool")
    }

    /// A session on vault `v`, as the lookup reads one, with this starter.
    fn session_started_by(starter: db::Starter) -> db::SessionRow {
        db::SessionRow {
            workspace_id: "v".to_string(),
            starter,
            ..Default::default()
        }
    }

    /// An identity's own pause, and a machine that is on, are answered from
    /// the session's row: no query is made, so a pool that reaches nothing
    /// still answers.
    #[tokio::test]
    async fn an_identitys_reach_is_answered_without_the_database_where_the_row_decides() {
        let pool = unreachable_pool();
        let of_machine = |paused| {
            session_started_by(db::Starter::Machine {
                identity_id: "i".to_string(),
                paused,
            })
        };
        assert!(starter_may_use_vault(&pool, &of_machine(false))
            .await
            .unwrap());
        assert!(!starter_may_use_vault(&pool, &of_machine(true))
            .await
            .unwrap());
        let of_paused_device = session_started_by(db::Starter::Device {
            identity_id: "i".to_string(),
            user_id: "u".to_string(),
            paused: true,
        });
        assert!(!starter_may_use_vault(&pool, &of_paused_device)
            .await
            .unwrap());
    }

    /// A person, and the person behind a device that is on, are asked of
    /// the database: with none to ask, the answer is an error, never a yes.
    #[tokio::test]
    async fn a_persons_reach_is_asked_of_the_database_and_an_error_is_never_a_yes() {
        let pool = unreachable_pool();
        for starter in [
            db::Starter::Person {
                user_id: "u".to_string(),
            },
            db::Starter::Device {
                identity_id: "i".to_string(),
                user_id: "u".to_string(),
                paused: false,
            },
        ] {
            let session = session_started_by(starter);
            assert!(
                starter_may_use_vault(&pool, &session).await.is_err(),
                "{}",
                session.starter.kind()
            );
        }
    }

    #[tokio::test]
    async fn a_named_workspace_passes_the_role_check_only_when_the_resolver_allows_it() {
        let pool = unreachable_pool();
        let yes = FixedResolver {
            allows: true,
            pick: None,
            fail: false,
        };
        let no = FixedResolver {
            allows: false,
            pick: None,
            fail: false,
        };
        assert!(role_allows_workspace(Some(&yes), &pool, "u", "w")
            .await
            .unwrap());
        // The refusal a member without access gets on a workspace they name.
        assert!(!role_allows_workspace(Some(&no), &pool, "u", "w")
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn a_named_workspace_passes_when_no_resolver_is_installed() {
        // The flat team: the role layer stands down, LIVENESS alone decides.
        assert!(role_allows_workspace(None, &unreachable_pool(), "u", "w")
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn a_failing_role_check_is_an_error_never_a_pass() {
        let down = FixedResolver {
            allows: true,
            pick: Some("w"),
            fail: true,
        };
        let pool = unreachable_pool();
        assert!(role_allows_workspace(Some(&down), &pool, "u", "w")
            .await
            .is_err());
        assert!(default_session_workspace(Some(&down), &pool, "u")
            .await
            .is_err());
    }

    #[tokio::test]
    async fn the_fallback_is_the_resolvers_pick_when_one_is_installed() {
        let pool = unreachable_pool();
        let picks = FixedResolver {
            allows: true,
            pick: Some("usable"),
            fail: false,
        };
        let none = FixedResolver {
            allows: true,
            pick: None,
            fail: false,
        };
        assert_eq!(
            default_session_workspace(Some(&picks), &pool, "u")
                .await
                .unwrap()
                .as_deref(),
            Some("usable")
        );
        // Nothing the user may use: no workspace, never the organization's oldest.
        assert_eq!(
            default_session_workspace(Some(&none), &pool, "u")
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn the_check_has_the_last_word_on_the_fallbacks_pick() {
        // A pick the per-workspace check refuses is no workspace: the two
        // readings of the rule cannot drift into a wider answer.
        let drifted = FixedResolver {
            allows: false,
            pick: Some("not-usable"),
            fail: false,
        };
        assert_eq!(
            default_session_workspace(Some(&drifted), &unreachable_pool(), "u")
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn the_fallback_reads_the_database_when_no_resolver_is_installed() {
        // With no resolver the answer is the organization's oldest workspace,
        // read from the database. This pool reaches none, so the read fails:
        // the arm went to the database and made nothing up.
        assert!(default_session_workspace(None, &unreachable_pool(), "u")
            .await
            .is_err());
    }
}

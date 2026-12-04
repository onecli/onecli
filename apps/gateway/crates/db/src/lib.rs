//! Direct database access via SQLx.
//!
//! Used when `DATABASE_URL` is set to query the PostgreSQL database directly,
//! bypassing the Next.js API. Vault connection state is managed by the gateway;
//! all other tables are read-only (Prisma / Next.js remains the writer).

use anyhow::{Context, Result};
use sqlx::postgres::PgPoolOptions;
use sqlx::{types::Json, FromRow, PgPool, Row};

/// Create a PostgreSQL connection pool from `DATABASE_URL`.
pub async fn create_pool(database_url: &str) -> Result<PgPool> {
    PgPoolOptions::new()
        .max_connections(5)
        .connect(database_url)
        .await
        .context("connecting to PostgreSQL")
}

// ── Row types ───────────────────────────────────────────────────────────

/// An agent row from the `agents` table.
#[derive(Debug, Default, FromRow)]
pub struct AgentRow {
    pub id: String,
    pub name: String,
    pub identifier: Option<String>,
    /// The agent's vault. The column is `vault_id`.
    #[sqlx(rename = "vault_id")]
    pub workspace_id: String,
    pub organization_id: String,
    /// Whether the agent has an `access_profile_agents` row at all. An
    /// agent that has one is resolved through its vault's profile only.
    pub has_profile_row: bool,
    /// The profile the row names, when that profile is in the agent's own
    /// organization. `None` with `has_profile_row` set is a broken link.
    pub profile_id: Option<String>,
    /// The vault the profile is linked to, fenced the same way.
    pub profile_vault_id: Option<String>,
    /// The id inside the `oc_agent_` credential this row was found by.
    /// `None` on the old token path. Safe to log and to cache.
    #[sqlx(default)]
    pub credential_token_id: Option<String>,
    /// When that credential stops, in milliseconds since the epoch. `None`
    /// for one that stops only when the agent is disconnected.
    #[sqlx(default)]
    pub credential_expires_at_ms: Option<i64>,
}

/// An agent found by its `oc_agent_` credential's id, with what is needed
/// to check the secret. The caller compares the hash: this row alone proves
/// nothing about who is asking.
#[derive(FromRow)]
pub struct AgentCredentialRow {
    #[sqlx(flatten)]
    pub agent: AgentRow,
    pub credential_id: String,
    /// Hex HMAC-SHA256 of the whole token under the pepper.
    pub secret_hash: String,
    /// Whether `last_used_at` is empty or more than a minute old.
    pub touch_due: bool,
}

// Written by hand: the derived form would print the stored hash.
impl std::fmt::Debug for AgentCredentialRow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentCredentialRow")
            .field("agent", &self.agent)
            .field("credential_id", &self.credential_id)
            .field("secret_hash", &"<redacted>")
            .field("touch_due", &self.touch_due)
            .finish()
    }
}

/// An old key (`oc_` or `oc_org_`) from the `managing_keys` table, which
/// holds only its hash.
#[derive(FromRow)]
pub struct ManagingKeyRow {
    pub id: String,
    pub organization_id: String,
    pub user_id: String,
    /// Hex HMAC-SHA256 of the whole token under the pepper.
    pub secret_hash: String,
    /// The one workspace a moved `oc_` key reached. `None` for `oc_org_`.
    pub legacy_workspace_id: Option<String>,
    pub revoked: bool,
    /// In milliseconds since the epoch. `None`: it does not expire.
    pub expires_at_ms: Option<i64>,
}

// Written by hand: the derived form would print the stored hash.
impl std::fmt::Debug for ManagingKeyRow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ManagingKeyRow")
            .field("id", &self.id)
            .field("organization_id", &self.organization_id)
            .field("user_id", &self.user_id)
            .field("secret_hash", &"<redacted>")
            .field("legacy_workspace_id", &self.legacy_workspace_id)
            .field("revoked", &self.revoked)
            .field("expires_at_ms", &self.expires_at_ms)
            .finish()
    }
}

/// How an agent's access resolves: through its vault's profile, or not at
/// all. An agent with no profile row, or a broken link, has no access.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentAccess {
    /// The agent's vault's profile: rules naming it apply to the agent.
    Profile(String),
    /// No profile row, or a profile row whose profile or vault link is
    /// gone, in another organization, or on another vault. Fail closed.
    Broken(BrokenLink),
}

/// Why a profile link is broken, for the operator's log line only. Never
/// sent to the agent: it is refused like an unknown token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrokenLink {
    /// The agent has no `access_profile_agents` row. A missing row means
    /// no access.
    NoProfileRow,
    /// The profile is gone, or it is in another organization.
    ProfileGone,
    /// The profile has no vault link in the agent's organization.
    VaultLinkGone,
    /// The profile is linked to a vault other than the agent's.
    VaultMismatch,
}

impl BrokenLink {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NoProfileRow => "no_profile_row",
            Self::ProfileGone => "profile_gone",
            Self::VaultLinkGone => "vault_link_gone",
            Self::VaultMismatch => "vault_mismatch",
        }
    }
}

impl AgentRow {
    /// The path this agent resolves on. A profile agent resolves only when
    /// its profile is linked to the agent's own vault.
    #[must_use]
    pub fn access(&self) -> AgentAccess {
        resolve_access(
            self.has_profile_row,
            self.profile_id.as_deref(),
            self.profile_vault_id.as_deref(),
            &self.workspace_id,
        )
    }
}

/// The decision behind [`AgentRow::access`], on the link columns alone.
fn resolve_access(
    has_profile_row: bool,
    profile_id: Option<&str>,
    profile_vault_id: Option<&str>,
    workspace_id: &str,
) -> AgentAccess {
    if !has_profile_row {
        return AgentAccess::Broken(BrokenLink::NoProfileRow);
    }
    match (profile_id, profile_vault_id) {
        (None, _) => AgentAccess::Broken(BrokenLink::ProfileGone),
        (Some(_), None) => AgentAccess::Broken(BrokenLink::VaultLinkGone),
        (Some(_), Some(vault)) if vault != workspace_id => {
            AgentAccess::Broken(BrokenLink::VaultMismatch)
        }
        (Some(profile), Some(_)) => AgentAccess::Profile(profile.to_string()),
    }
}

/// A secret row from the `secrets` table.
#[derive(Debug, Default, FromRow)]
pub struct SecretRow {
    pub id: String,
    /// User-chosen label. Shown to the agent (sanitized) when two custom
    /// secrets collide on one injection slot.
    pub name: String,
    /// "workspace" | "organization": the level the secret was stored at.
    pub scope: String,
    #[sqlx(rename = "type")]
    pub type_: String,
    /// "inline" (value stored in `encrypted_value`) | "onepassword" (value
    /// resolved from `op_ref` via the 1Password connection at request time) |
    /// "keepersecurity" (resolved from `keepersecurity_ref` via the Keeper connection).
    pub value_source: String,
    /// Present for inline secrets; `None` for 1Password-sourced ones.
    pub encrypted_value: Option<String>,
    /// `op://vault/item/field` reference, set for 1Password-sourced secrets.
    /// The column is `onepassword_ref`.
    #[sqlx(rename = "onepassword_ref")]
    pub op_ref: Option<String>,
    /// `keeper://<record-uid>/field/<name>` reference, set for Keeper-Security-sourced secrets.
    pub keepersecurity_ref: Option<String>,
    pub host_pattern: String,
    pub path_pattern: Option<String>,
    pub injection_config: Option<serde_json::Value>,
    pub metadata: Option<serde_json::Value>,
    /// The vault the secret is in. `None` for an organization-level secret.
    /// Read by [`within_vault`], the second guard of a vault-only connect.
    /// The column is `vault_id`.
    #[sqlx(rename = "vault_id")]
    pub workspace_id: Option<String>,
    /// The person allowed this secret over plain `http://`.
    pub allow_plain_http: bool,
}

/// A credential row that knows its vault: what [`within_vault`] checks.
pub trait InVault {
    /// The row's id.
    fn id(&self) -> &str;
    /// The vault the row is in, or `None` for an organization-level row.
    fn vault_id(&self) -> Option<&str>;
}

impl InVault for SecretRow {
    fn id(&self) -> &str {
        &self.id
    }
    fn vault_id(&self) -> Option<&str> {
        self.workspace_id.as_deref()
    }
}

impl InVault for AppConnectionRow {
    fn id(&self) -> &str {
        &self.id
    }
    fn vault_id(&self) -> Option<&str> {
        self.workspace_id.as_deref()
    }
}

/// The organization items shared with one vault, by id, per table. Read
/// once when the vault's credentials load, never per request. Empty unless
/// the build installs a reader (`context::hooks::SharedItems`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SharedItems {
    pub secret_ids: Vec<String>,
    pub app_connection_ids: Vec<String>,
}

/// Never outside the vault: keep the rows in `vault_id`,
/// and the organization-level rows whose id is in `shared` (the items shared
/// with this vault). Another vault's row, and an organization row not
/// shared with the vault, both go, whatever rule named them. The second
/// guard of a vault-only connect, after the fetch.
pub fn within_vault<T: InVault>(rows: &mut Vec<T>, vault_id: &str, shared: &[String]) {
    rows.retain(|row| match row.vault_id() {
        Some(vault) => vault == vault_id,
        None => shared.iter().any(|id| id == row.id()),
    });
}

/// A user row from the `users` table.
#[derive(Debug, FromRow)]
pub struct UserRow {
    pub id: String,
}

/// Whose an old `oc_` key is and the one workspace it reaches, as the key
/// check carries them once the key's hashed row is found.
#[derive(Debug)]
pub struct ApiKeyRow {
    pub user_id: String,
    pub workspace_id: String,
}

/// Whose an old `oc_org_` key is and its organization, as the key check
/// carries them once the key's hashed row is found.
///
/// Built by the merged auth path in every edition (`auth.rs`); the
/// admin/owner ROLE recheck on top is cloud-gated, while active-membership
/// liveness is checked everywhere.
#[derive(Debug)]
pub struct OrgApiKeyRow {
    pub user_id: String,
    pub organization_id: String,
}

/// A vault connection row from the `external_sources` table.
#[derive(Debug, FromRow)]
#[allow(dead_code)]
pub struct ExternalSourceRow {
    pub id: String,
    pub provider: String,
    pub name: Option<String>,
    pub status: String,
    pub connection_data: Option<serde_json::Value>,
    /// The row's version: Postgres's `xmin`, the id of the transaction that
    /// last wrote it. Every UPDATE (and every upsert's conflict branch) stamps
    /// a new one, so a cached copy of the connection is current exactly when
    /// its generation still matches the row's. See [`ExternalSourceGeneration`].
    pub generation: ExternalSourceGeneration,
    /// The organization of the row's workspace: the owner of its sealed values.
    pub organization_id: String,
}

/// A vault connection row's version, as read from `xmin`.
///
/// Only equality is meaningful (the inner value is public so tests can mint
/// one, not to be ordered or interpreted — `xid`s wrap). Gateways compare
/// the generation they loaded a session at against the row's current one to
/// tell whether the connection was re-paired (or rewritten) since — the signal
/// that crosses gateway instances, because the row is the one thing they all
/// share. `xmin` is preserved by VACUUM FREEZE (the frozen flag is a separate
/// infomask bit), so an untouched row never reads as changed.
///
/// Read in SQL as `xmin::text::bigint` (`xid` has no direct integer cast; its
/// text form is the decimal id) by every vault-connection query below.
#[derive(Debug, Clone, Copy, PartialEq, Eq, sqlx::Type)]
#[sqlx(transparent)]
pub struct ExternalSourceGeneration(pub i64);

// ── Queries ─────────────────────────────────────────────────────────────

/// Look up a user by their external auth ID (the identity provider's subject).
pub async fn find_user_by_external_auth_id(
    pool: &PgPool,
    external_auth_id: &str,
) -> Result<Option<UserRow>> {
    sqlx::query_as::<_, UserRow>(r#"SELECT id FROM users WHERE external_auth_id = $1 LIMIT 1"#)
        .bind(external_auth_id)
        .fetch_optional(pool)
        .await
        .context("querying user by external_auth_id")
}

/// Resolve a live browser session to its user.
///
/// The session table is the self-hosted identity layer's source of truth
/// (better-auth writes it): the cookie carries this token, and signing out or
/// revoking deletes the row, so a withdrawn session stops resolving here the
/// moment it is withdrawn — no token lifetime to wait out. Expiry is checked
/// in the query for the same reason: the row outlives its validity until
/// something sweeps it.
pub async fn find_user_by_session_token(pool: &PgPool, token: &str) -> Result<Option<UserRow>> {
    sqlx::query_as::<_, UserRow>(
        r#"SELECT u.id
           FROM sessions s
           JOIN users u ON u.id = s.user_id
           WHERE s.token = $1 AND s.expires_at > (now() AT TIME ZONE 'utc')
           LIMIT 1"#,
    )
    .bind(token)
    .fetch_optional(pool)
    .await
    .context("querying user by session token")
}

/// Find the default workspace ID for a user (onprem session fallback, flat
/// teams only).
///
/// Resolves user → first organization → first workspace in that organization,
/// by any creator, never another person's personal vault. That is right only
/// where every member may use every workspace: `context::auth` calls this
/// when the build installs no role check, and asks the role check for the
/// pick when it does.
///
/// Never called on the cloud edition, which is multi-workspace and requires an
/// explicit `X-Workspace-Id`, validated with [`user_can_access_workspace`].
pub async fn find_default_workspace_id_by_user(
    pool: &PgPool,
    user_id: &str,
) -> Result<Option<String>> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT p.id
           FROM organization_members om
           INNER JOIN vaults p ON p.organization_id = om.organization_id
           WHERE om.user_id = $1 AND om.status <> 'suspended'
             AND (p.personal_user_id IS NULL OR p.personal_user_id = $1)
           ORDER BY om.created_at ASC, p.created_at ASC
           LIMIT 1"#,
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await
    .context("querying default workspace for user via organization_members")?;

    Ok(row.map(|(id,)| id))
}

/// Verify that a workspace belongs to the given organization.
pub async fn verify_workspace_in_org(
    pool: &PgPool,
    workspace_id: &str,
    organization_id: &str,
) -> Result<bool> {
    let row: Option<(String,)> =
        sqlx::query_as(r#"SELECT id FROM vaults WHERE id = $1 AND organization_id = $2 LIMIT 1"#)
            .bind(workspace_id)
            .bind(organization_id)
            .fetch_optional(pool)
            .await
            .context("verifying workspace belongs to organization")?;
    Ok(row.is_some())
}

/// Verify that a user may access a workspace — i.e. the workspace belongs to an
/// organization the user is a member of, and it is not another person's
/// personal vault. Scopes browser requests signed in through the hosted
/// identity provider to the `X-Workspace-Id` they specify instead of a
/// default workspace.
///
/// A personal vault (`personal_user_id` set) is its person's alone: no
/// standing reaches another person's, an admin's and an owner's included.
/// This is the liveness gate every edition runs, so the rule holds whatever
/// role check a build installs on top.
pub async fn user_can_access_workspace(
    pool: &PgPool,
    user_id: &str,
    workspace_id: &str,
) -> Result<bool> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT p.id
           FROM organization_members om
           INNER JOIN vaults p ON p.organization_id = om.organization_id
           WHERE om.user_id = $1 AND p.id = $2
             AND om.status <> 'suspended'
             AND (p.personal_user_id IS NULL OR p.personal_user_id = $1)
           LIMIT 1"#,
    )
    .bind(user_id)
    .bind(workspace_id)
    .fetch_optional(pool)
    .await
    .context("verifying user has access to workspace")?;
    Ok(row.is_some())
}

/// Whether a user is an ACTIVE (non-suspended) member of an organization. The
/// unconditional LIVENESS gate on org-key auth — checked in every edition, so
/// an org key dies the moment its user is suspended or removed. The
/// admin/owner ROLE recheck on top runs only when the build installs the
/// role check hook.
pub async fn user_is_active_org_member(
    pool: &PgPool,
    user_id: &str,
    organization_id: &str,
) -> Result<bool> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT user_id
           FROM organization_members
           WHERE user_id = $1 AND organization_id = $2
             AND status <> 'suspended'
           LIMIT 1"#,
    )
    .bind(user_id)
    .bind(organization_id)
    .fetch_optional(pool)
    .await
    .context("verifying user is an active org member")?;
    Ok(row.is_some())
}

/// The agent lookup, shared by both ways an agent proves itself, so the
/// profile fences can never differ between them. `$columns` and `$join` add
/// what one lookup needs on top, `$filter` is its `WHERE`.
macro_rules! agent_lookup_sql {
    ($columns:literal, $join:literal, $filter:literal) => {
        concat!(
            "SELECT a.id, a.name, a.identifier, a.vault_id, p.organization_id,
                  (ap.agent_id IS NOT NULL) AS has_profile_row,
                  prof.id AS profile_id,
                  apv.vault_id AS profile_vault_id",
            $columns,
            " FROM agents a
           JOIN vaults p ON a.vault_id = p.id
           JOIN organizations o ON p.organization_id = o.id ",
            $join,
            " LEFT JOIN access_profile_agents ap ON ap.agent_id = a.id
           LEFT JOIN access_profiles prof
                  ON prof.id = ap.access_profile_id
                 AND ap.organization_id = p.organization_id
                 AND prof.organization_id = p.organization_id
           LEFT JOIN access_profile_vaults apv
                  ON apv.access_profile_id = prof.id
                 AND apv.organization_id = p.organization_id
           WHERE ",
            $filter,
            " LIMIT 1"
        )
    };
}

/// Look up an agent by its id, inside one organization. An id of another
/// organization's agent finds nothing: the organization is in the query,
/// not checked after it. For a caller that already knows both and holds no
/// credential of the agent's.
pub async fn find_agent_by_id_in_organization(
    pool: &PgPool,
    organization_id: &str,
    agent_id: &str,
) -> Result<Option<AgentRow>> {
    sqlx::query_as::<_, AgentRow>(agent_lookup_sql!(
        "",
        "",
        "a.id = $1 AND p.organization_id = $2"
    ))
    .bind(agent_id)
    .bind(organization_id)
    .fetch_optional(pool)
    .await
    .context("querying agent by id in organization")
}

/// Look up an agent by the id inside its `oc_agent_` credential. A
/// stopped credential finds nothing. The credential must be in the agent's
/// own organization. The secret is NOT checked here: the caller compares
/// `secret_hash`, then checks the expiry.
pub async fn find_agent_by_credential_id(
    pool: &PgPool,
    token_id: &str,
) -> Result<Option<AgentCredentialRow>> {
    sqlx::query_as::<_, AgentCredentialRow>(agent_lookup_sql!(
        ", c.token_id AS credential_token_id,
           (floor(extract(epoch FROM c.expires_at) * 1000))::bigint AS credential_expires_at_ms,
           c.id AS credential_id,
           c.secret_hash,
           (c.last_used_at IS NULL
            OR c.last_used_at < (now() AT TIME ZONE 'utc') - interval '1 minute') AS touch_due",
        "JOIN agent_credentials c
                  ON c.agent_id = a.id
                 AND c.organization_id = p.organization_id",
        "c.token_id = $1 AND c.revoked_at IS NULL"
    ))
    .bind(token_id)
    .fetch_optional(pool)
    .await
    .context("querying agent by credential id")
}

/// Record that an agent credential was just used. Writes at most once a
/// minute per credential: the condition is in the statement, so two
/// gateways racing write once. Returns whether this call wrote.
pub async fn touch_agent_credential(pool: &PgPool, credential_id: &str) -> Result<bool> {
    let done = sqlx::query(
        r#"UPDATE agent_credentials
           SET last_used_at = (now() AT TIME ZONE 'utc')
           WHERE id = $1
             AND (last_used_at IS NULL
                  OR last_used_at < (now() AT TIME ZONE 'utc') - interval '1 minute')"#,
    )
    .bind(credential_id)
    .execute(pool)
    .await
    .context("recording agent credential use")?;
    Ok(done.rows_affected() > 0)
}

/// Store an agent credential's hash under the current pepper, after it
/// checked out under an earlier one. Pinned to the old hash, so a row
/// changed meanwhile is left alone.
pub async fn rehash_agent_credential(
    pool: &PgPool,
    credential_id: &str,
    old_hash: &str,
    new_hash: &str,
) -> Result<bool> {
    let done = sqlx::query(
        r#"UPDATE agent_credentials SET secret_hash = $3 WHERE id = $1 AND secret_hash = $2"#,
    )
    .bind(credential_id)
    .bind(old_hash)
    .bind(new_hash)
    .execute(pool)
    .await
    .context("rehashing agent credential")?;
    Ok(done.rows_affected() > 0)
}

/// Look up an old key by the hash of its whole token, one candidate per
/// pepper. Only rows of old keys (`created_via = 'migrated'`): a new
/// managing key (`oc_key_`) is never found here, whatever its hash.
/// A revoked or expired row IS returned, marked, so the caller can say why
/// it refuses it.
pub async fn find_managing_key_by_hash(
    pool: &PgPool,
    hash_candidates: &[String],
) -> Result<Option<ManagingKeyRow>> {
    sqlx::query_as::<_, ManagingKeyRow>(
        r#"SELECT id, organization_id, user_id, secret_hash, legacy_workspace_id,
                  (revoked_at IS NOT NULL) AS revoked,
                  (floor(extract(epoch FROM expires_at) * 1000))::bigint AS expires_at_ms
           FROM managing_keys
           WHERE secret_hash = ANY($1) AND created_via = 'migrated'
           LIMIT 1"#,
    )
    .bind(hash_candidates)
    .fetch_optional(pool)
    .await
    .context("querying managing_keys by hash")
}

/// Store a moved old key's hash under the current pepper, after it checked
/// out under an earlier one. Pinned to the old hash, as the API does.
pub async fn rehash_managing_key(
    pool: &PgPool,
    key_id: &str,
    old_hash: &str,
    new_hash: &str,
) -> Result<bool> {
    let done = sqlx::query(
        r#"UPDATE managing_keys SET secret_hash = $3 WHERE id = $1 AND secret_hash = $2"#,
    )
    .bind(key_id)
    .bind(old_hash)
    .bind(new_hash)
    .execute(pool)
    .await
    .context("rehashing managing key")?;
    Ok(done.rows_affected() > 0)
}

/// The `(organization, workspace)` of each id that names a workspace, in one
/// query. An id that names none is left out.
pub async fn find_workspace_orgs_by_ids(
    pool: &PgPool,
    workspace_ids: &[String],
) -> Result<Vec<(String, String)>> {
    if workspace_ids.is_empty() {
        return Ok(Vec::new());
    }
    sqlx::query_as(r#"SELECT organization_id, id FROM vaults WHERE id = ANY($1) ORDER BY id"#)
        .bind(workspace_ids)
        .fetch_all(pool)
        .await
        .context("querying organizations by workspace ids")
}

/// Every workspace of an organization, by id. For a flush the API asks for
/// by organization: each of its workspaces holds cached entries of its own.
pub async fn find_workspace_ids_by_organization(
    pool: &PgPool,
    organization_id: &str,
) -> Result<Vec<String>> {
    sqlx::query_scalar(r#"SELECT id FROM vaults WHERE organization_id = $1 ORDER BY id"#)
        .bind(organization_id)
        .fetch_all(pool)
        .await
        .context("querying vaults by organization_id")
}

/// Look up the organization ID for a workspace.
pub async fn find_organization_id_by_workspace(
    pool: &PgPool,
    workspace_id: &str,
) -> Result<Option<String>> {
    let row: Option<(String,)> =
        sqlx::query_as(r#"SELECT organization_id FROM vaults WHERE id = $1 LIMIT 1"#)
            .bind(workspace_id)
            .fetch_optional(pool)
            .await
            .context("querying organization_id by vault id")?;
    Ok(row.map(|(oid,)| oid))
}

/// Find all secrets for a given workspace.
pub async fn find_secrets_by_workspace(
    pool: &PgPool,
    workspace_id: &str,
) -> Result<Vec<SecretRow>> {
    sqlx::query_as::<_, SecretRow>(
        r#"SELECT id, name, scope, type, value_source, encrypted_value, onepassword_ref, keepersecurity_ref, host_pattern, path_pattern, injection_config, metadata, vault_id, allow_plain_http FROM secrets WHERE vault_id = $1 AND enabled AND deleted_at IS NULL"#,
    )
    .bind(workspace_id)
    .fetch_all(pool)
    .await
    .context("querying secrets by vault_id")
}

/// The organization-level secrets of `organization_id` among `ids`: the
/// items shared with a vault. An id of another organization, or of a
/// vault's own row, finds nothing.
pub async fn find_org_secrets_by_ids(
    pool: &PgPool,
    organization_id: &str,
    ids: &[String],
) -> Result<Vec<SecretRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    sqlx::query_as::<_, SecretRow>(
        r#"SELECT id, name, scope, type, value_source, encrypted_value, onepassword_ref, keepersecurity_ref, host_pattern, path_pattern, injection_config, metadata, vault_id, allow_plain_http
           FROM secrets
           WHERE organization_id = $1 AND scope = 'organization' AND vault_id IS NULL
             AND enabled AND deleted_at IS NULL AND id = ANY($2)"#,
    )
    .bind(organization_id)
    .bind(ids)
    .fetch_all(pool)
    .await
    .context("querying shared secrets by id")
}

/// Update a secret's encrypted value (used for token refresh). The value
/// now set is a rotation: `rotated_at` moves, and one audit row is written
/// in the same statement, by the service `gateway` (see
/// [`replace_app_connection_credentials`]).
pub async fn update_secret_value(
    pool: &PgPool,
    secret_id: &str,
    encrypted_value: &str,
) -> Result<()> {
    let row = sqlx::query(
        r#"WITH updated AS (
             UPDATE secrets s SET encrypted_value = $1, rotated_at = now(), updated_at = now()
             WHERE s.id = $2
             RETURNING s.id, s.scope, s.vault_id,
                       COALESCE(s.organization_id,
                                (SELECT w.organization_id FROM vaults w WHERE w.id = s.vault_id)) AS org_id
           ), audited AS (
             INSERT INTO audit_logs
             (id, vault_id, organization_id, user_id, user_email, action, service, status,
              source, metadata, actor_kind, service_actor, created_at)
           SELECT gen_random_uuid()::text,
                  CASE WHEN u.scope = 'workspace' THEN u.vault_id ELSE NULL END,
                  u.org_id, o.user_id, o.user_email, 'rotate', 'secret', 'success',
                  'app', jsonb_build_object('itemId', u.id), 'service', 'gateway', now()
           FROM updated u
           CROSS JOIN LATERAL (
             SELECT m.user_id, m.user_email FROM organization_members m
             WHERE m.organization_id = u.org_id AND m.role = 'owner' AND m.status <> 'suspended'
             ORDER BY m.created_at, m.user_id LIMIT 1
           ) o
             RETURNING 1
           )
           SELECT (SELECT count(*) FROM updated) AS written,
                  (SELECT count(*) FROM audited) AS audited,
                  (SELECT org_id FROM updated LIMIT 1) AS org_id"#,
    )
    .bind(encrypted_value)
    .bind(secret_id)
    .fetch_one(pool)
    .await
    .context("updating secret encrypted value")?;
    warn_if_unaudited(&row, secret_id);
    Ok(())
}

/// A landed write-back whose organization has no active owner writes no
/// audit row (the write is never refused for it). Say so, by ids only.
fn warn_if_unaudited(row: &sqlx::postgres::PgRow, item_id: &str) {
    let written: i64 = row.get("written");
    let audited: i64 = row.get("audited");
    if written > 0 && audited == 0 {
        let org_id: Option<String> = row.get("org_id");
        tracing::warn!(
            item_id,
            org_id = org_id.as_deref().unwrap_or(""),
            "rotation written with no audit row: the organization has no active owner"
        );
    }
}

// ── New-model policy queries (policy_rules) ────────────────────────────────
//
// Shared by every edition: the engine loads the ACTIVE published
// generation of a scope's rules with their identities + targets aggregated as
// JSON (parsed by the engine's assembler), ordered by `priority` (first-match
// order). The differentiating loaders (org scope, principal set, availability)
// live behind the gateway's hooks and in `policy-engine`'s
// loaders; a build without those hooks resolves them to empty without
// querying.

/// One aggregated identity (from `json_agg`, camelCase keys). Exactly one of the
/// three principal columns is set per row (the DB `one_principal` CHECK); the
/// engine decodes it to the matching `Identity` variant. The non-agent kinds
/// are cloud/EE-only (OSS decodes them fail-closed).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyIdentityRow {
    pub agent_id: Option<String>,
    pub user_id: Option<String>,
    pub group_id: Option<String>,
    /// A vault's access profile: matches the agents on it. Absent
    /// in payloads cached before the field existed.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// One aggregated target (camelCase keys). `app_connection_id`/`secret_id`
/// name a specific credential to INJECT at connect, and the block/allow
/// engine ALSO gates their hosts: a secret target by its resolved host pattern,
/// a connection target by its provider's catalog hosts (permit on allow, block on
/// block — the app/secret symmetry).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyTargetRow {
    pub kind: String,
    pub app_provider: Option<String>,
    #[serde(default)]
    pub app_tools: Vec<String>,
    /// kind=app: "organization" | "workspace" → inject ALL the agent's
    /// connections of `app_provider` at that level; NULL = the app-permission
    /// block/allow rule (no injection).
    pub app_connection_scope: Option<String>,
    pub app_connection_id: Option<String>,
    pub secret_id: Option<String>,
    /// kind=secret: "organization" | "workspace" → inject ALL the agent's
    /// secrets at that level; NULL = a specific `secret_id` target.
    pub secret_scope: Option<String>,
    pub host_pattern: Option<String>,
    pub path_pattern: Option<String>,
    pub method: Option<String>,
}

/// A published `policy_rules` rule with its identity + target rows aggregated
/// into JSON arrays, DECODED into typed vectors at load (`Json<Vec<…>>`). Serde so
/// it rides in `ConnectResponse` — loaded once at connection resolution (cached
/// 60s), so the per-request decision path never touches the DB and, because the
/// JSON is parsed here at load, never re-parses the aggregate per request either.
#[derive(Debug, Clone, PartialEq, FromRow, serde::Serialize, serde::Deserialize)]
pub struct PolicyRuleV2Row {
    pub id: String,
    /// Generation-stable identity — the rate counter keys on it (survives republishes).
    pub logical_id: String,
    pub name: String,
    /// Rule origin (custom | app_permission | blocklist | default | equipment).
    /// `equipment` rules are INJECTION-ONLY: the block/allow assembler
    /// drops them; the connect-time inject-selection reads them.
    pub source: String,
    pub priority: i32,
    pub is_default: bool,
    pub action: String,
    pub rate_limit: Option<i32>,
    pub rate_limit_window: Option<String>,
    pub require_approval: bool,
    pub conditions: Option<serde_json::Value>,
    pub identities: Json<Vec<PolicyIdentityRow>>,
    pub targets: Json<Vec<PolicyTargetRow>>,
}

/// The agent's principal context for a connection — a cloud/EE-only shape,
/// resolved by the EE loaders at connection resolution. Always empty in OSS
/// (agent-only identities); part of the shared `ConnectResponse` so both
/// builds serialize the same struct.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PrincipalSet {
    /// Human users the agent's workspace grants, directly or as
    /// members of a granted group.
    pub user_ids: Vec<String>,
    /// Groups to match: those granted to the workspace directly, plus
    /// every group the inherited users belong to (org-fenced).
    pub group_ids: Vec<String>,
}

/// The published new-model rules for a connection's org + workspace scopes, loaded
/// during connection resolution (cached with `ConnectResponse`). Empty when the
/// engine is off, the org isn't backfilled, or a load errored — the enforce seam
/// then reverts to the legacy path. Shared so `ConnectResponse` can carry it;
/// only cloud ever populates it.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PolicyV2Rules {
    pub org: Vec<PolicyRuleV2Row>,
    pub workspace: Vec<PolicyRuleV2Row>,
    /// The connection's resolved principal set. Empty unless some
    /// loaded rule targets a user/group identity (lazy). Only cloud ever
    /// populates it.
    #[serde(default)]
    pub principals: PrincipalSet,
    /// The connecting agent's vault profile, when it resolves
    /// through one. A rule naming this profile applies to the agent.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// The org+workspace custom secrets' host patterns, so a `secret` target
    /// can permit/deny its host DB-free per request. Empty unless a loaded rule has
    /// a secret target (lazy). Populated by both the OSS core and the EE engine
    /// (`find_secret_hosts` is shared).
    #[serde(default)]
    pub secret_hosts: SecretHosts,
    /// The org+workspace app connections' providers, so a `connection` target can
    /// resolve to its provider's catalog hosts and permit/deny them DB-free per
    /// request (the same symmetry as a secret target). Empty unless a loaded rule has a
    /// connection target (lazy). Only cloud ever populates it.
    #[serde(default)]
    pub connection_providers: ConnectionProviders,
}

/// The host patterns of the acting org+workspace custom secrets, resolved ONCE at
/// connection resolution (cached with `PolicyV2Rules`) so the block/allow engine
/// can let a `secret` target PERMIT/deny its host DB-free per request.
/// `by_id` serves a specific `secret_id` target; `workspace_hosts`/`org_hosts` serve
/// a `secret_scope` ("all secrets at a level") target. Each secret contributes ALL
/// the hosts its credential injects on (`secret_inject::secret_host_patterns`) — a
/// list, because an OAuth-mode OpenAI secret is valid on several hosts — so
/// enforcement covers at least the injection surface (injection additionally
/// carves out `auth.openai.com`; wider enforcement is fail-safe). Populated
/// whenever a loaded rule has a
/// secret target (the lazy skip leaves it empty otherwise).
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct SecretHosts {
    /// A specific secret's id → every host pattern its credential injects on.
    pub by_id: std::collections::HashMap<String, Vec<String>>,
    /// Every WORKSPACE-scoped secret's host patterns (for `secret_scope="workspace"`).
    pub workspace_hosts: Vec<String>,
    /// Every ORG-scoped secret's host patterns (for `secret_scope="organization"`).
    pub org_hosts: Vec<String>,
}

/// The providers of the acting org+workspace app connections, resolved ONCE at
/// connection resolution (cached with `PolicyV2Rules`) so the block/allow engine
/// can decode a `connection` target to its provider — whose catalog hosts it then
/// permits/denies, symmetric with a `secret` target. Fenced at load
/// (`find_connection_providers`), so a forged/foreign connection id resolves to
/// nothing (the target never matches — fail-closed, like a deleted secret). Empty
/// in OSS and whenever no loaded rule has a connection target (the lazy skip).
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ConnectionProviders {
    /// A connection's id → its `provider` (e.g. "gmail").
    pub by_id: std::collections::HashMap<String, String>,
}

/// The specific credentials the connect's published v2 rules ALLOW the
/// requesting agent to have injected — derived ONCE at connect-resolution from
/// the already-loaded `PolicyV2Rules` (pure, DB-free). This selection is
/// the WHOLE story for the org/workspace tiers: every agent is
/// rule-selected (the legacy `agents.secret_mode` column is dropped).
/// NOT cached on its own — it feeds the resolvers whose output
/// (`injection_rules` / `app_connections`) is what rides `ConnectResponse`.
#[derive(Debug, Clone, Default)]
pub struct InjectSelection {
    /// Specific `Secret` ids named by the agent's matching `kind=secret` allow
    /// targets.
    pub secret_ids: std::collections::HashSet<String>,
    /// Specific `AppConnection` id → its access limit (the matching rule's
    /// conditions) for `kind=connection` allow targets.
    pub connections: std::collections::HashMap<String, Option<serde_json::Value>>,
    /// (provider, level) pairs from `kind=app` allow targets carrying a
    /// `connection_scope`: inject ALL the agent's connections of `provider` at
    /// that org/workspace `level`. The grant itself carries no per-connection
    /// access limit, but the connections it resolves to are still bounded by
    /// `boundaries` below, applied where those ids are read from the database.
    pub app_scopes: Vec<(String, String)>,
    /// Connection id → the ORG's resource boundary for it, when the
    /// organization restricts how far that credential may reach. Kept separate
    /// from `connections` because a boundary is not a grant: it applies to
    /// whatever the agent ends up with, including a connection pulled in by an
    /// `app_scopes` (provider-level) grant, which is resolved from the database
    /// long after the rules are folded. Always empty in OSS.
    pub boundaries: std::collections::HashMap<String, serde_json::Value>,
    /// Levels ("organization" | "workspace") from `kind=secret` allow targets
    /// carrying a `secret_scope`: inject ALL the agent's secrets at that level
    /// (a level selection, no per-secret guard).
    pub secret_scopes: Vec<String>,
}

impl InjectSelection {
    /// Whether the agent's allow rules select this connection: by its id
    /// (`kind=connection`), or as one of ALL its connections of `provider` at
    /// `scope` (`kind=app` + `connection_scope`).
    #[must_use]
    pub fn selects_connection(&self, id: &str, provider: &str, scope: &str) -> bool {
        self.connections.contains_key(id)
            || self
                .app_scopes
                .iter()
                .any(|(p, s)| p == provider && s == scope)
    }
}

/// The apps a connection's workspace may reach, resolved by the app access
/// hook (`context::hooks::AppAccess`) at connection resolution. `restricted =
/// false`, the default and what the default hook returns, means EVERY app is
/// available and the per-request pre-check is a no-op.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ReachableApps {
    pub restricted: bool,
    pub providers: Vec<String>,
}

pub const POLICY_V2_SELECT: &str = r#"
    SELECT r.id, r.logical_id, r.name, r.source, r.priority, r.is_default, r.action,
           r.rate_limit, r.rate_limit_window, r.require_approval, r.conditions,
           COALESCE((
             SELECT json_agg(json_build_object(
               'agentId', i.agent_id,
               'userId', i.user_id, 'groupId', i.group_id,
               'profileId', i.access_profile_id))
             FROM policy_rule_identities i WHERE i.rule_id = r.id
           ), '[]'::json) AS identities,
           COALESCE((
             SELECT json_agg(json_build_object(
               'kind', t.kind, 'appProvider', t.app_provider, 'appTools', t.app_tools,
               'appConnectionScope', t.app_connection_scope,
               'appConnectionId', t.app_connection_id, 'secretId', t.secret_id,
               'secretScope', t.secret_scope,
               'hostPattern', t.host_pattern, 'pathPattern', t.path_pattern,
               'method', t.method))
             FROM policy_rule_targets t WHERE t.rule_id = r.id
           ), '[]'::json) AS targets
    FROM policy_rules r
"#;

/// Active published workspace-scope rules (max published generation), first-match
/// ordered.
pub async fn find_published_policy_rules_v2_by_workspace(
    pool: &PgPool,
    workspace_id: &str,
) -> Result<Vec<PolicyRuleV2Row>> {
    sqlx::query_as::<_, PolicyRuleV2Row>(&format!(
        r#"{POLICY_V2_SELECT}
           WHERE r.vault_id = $1 AND r.scope = 'workspace'
             AND r.status = 'published' AND r.enabled = true
             AND r.generation = (
               SELECT max(generation) FROM policy_rules
               WHERE vault_id = $1 AND scope = 'workspace' AND status = 'published')
           ORDER BY r.priority, r.logical_id, r.id"#
    ))
    .bind(workspace_id)
    .fetch_all(pool)
    .await
    .context("querying policy_rules by vault_id")
}

/// Resolve the providers of the acting org+workspace app connections so the
/// block/allow engine can decode a `connection` target to its provider's catalog
/// hosts (the secret symmetry). ORG+WORKSPACE-FENCED exactly like
/// `find_secret_hosts` — a workspace connection via `workspace_id = $2`, an org
/// connection via `organization_id = $1 AND scope = 'organization'` — so a
/// forged/foreign connection id can NEVER resolve (it simply isn't in the fenced
/// set → the target never matches). No status filter: the row's existence is the
/// reference (deletion cascades the target row away; this map only covers the
/// ~60s cache window). Run once at connect (cached with `PolicyV2Rules`); the
/// per-request path never touches the DB.
pub async fn find_connection_providers(
    pool: &PgPool,
    organization_id: &str,
    workspace_id: &str,
) -> Result<ConnectionProviders> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        r#"
        SELECT id, provider FROM app_connections
        WHERE (vault_id = $2
           OR (organization_id = $1 AND scope = 'organization'))
          AND deleted_at IS NULL
        "#,
    )
    .bind(organization_id)
    .bind(workspace_id)
    .fetch_all(pool)
    .await
    .context("resolving connection providers")?;

    Ok(ConnectionProviders {
        by_id: rows.into_iter().collect(),
    })
}

// ── App config queries (BYOC credentials) ─────────────────────────────

/// An app config row from the `app_configs` table.
#[derive(Debug, FromRow)]
pub struct AppConfigRow {
    /// The row id and its organization (its own, or its workspace's): the
    /// owner its `credentials` are sealed for.
    pub id: String,
    pub owner_org_id: String,
    pub settings: Option<serde_json::Value>,
    pub credentials: Option<String>,
}

/// Find an enabled BYOC app config for a workspace, trying `keys` in order
/// (most specific first: the app id, then its vendor group, e.g.
/// `["gmail", "google"]`). The first key with an enabled row wins.
pub async fn find_app_config(
    pool: &PgPool,
    workspace_id: &str,
    keys: &[&str],
) -> Result<Option<AppConfigRow>> {
    sqlx::query_as::<_, AppConfigRow>(
        r#"SELECT ac.id, COALESCE(ac.organization_id, (SELECT w.organization_id FROM vaults w WHERE w.id = ac.vault_id)) AS owner_org_id, ac.settings, ac.credentials FROM app_configs ac
           WHERE vault_id = $1 AND provider = ANY($2) AND enabled = true
           ORDER BY array_position($2, provider)
           LIMIT 1"#,
    )
    .bind(workspace_id)
    .bind(keys)
    .fetch_optional(pool)
    .await
    .context("querying app_config by vault_id + provider")
}

/// Find an enabled org-level BYOC app config for an organization, trying
/// `keys` in order like [`find_app_config`].
///
/// Org-level app configs are writable only through the EE org surface
/// (`POST /v1/org/apps/:provider/config`); OSS has no way to create them, so
/// this lookup simply finds no rows there and degrades to `None`.
pub async fn find_app_config_by_org(
    pool: &PgPool,
    organization_id: &str,
    keys: &[&str],
) -> Result<Option<AppConfigRow>> {
    sqlx::query_as::<_, AppConfigRow>(
        r#"SELECT ac.id, COALESCE(ac.organization_id, (SELECT w.organization_id FROM vaults w WHERE w.id = ac.vault_id)) AS owner_org_id, ac.settings, ac.credentials FROM app_configs ac
           WHERE organization_id = $1 AND provider = ANY($2)
             AND scope = 'organization' AND enabled = true
           ORDER BY array_position($2, provider)
           LIMIT 1"#,
    )
    .bind(organization_id)
    .bind(keys)
    .fetch_optional(pool)
    .await
    .context("querying app_config by organization_id + provider")
}

/// Find the enabled BYOC app config that minted a specific connection, via the
/// provenance link `app_connections.app_config_id`.
///
/// A connection's OAuth refresh token is bound to the client that minted it, so
/// refresh must reuse exactly that config — even when the resolver's tier order
/// (workspace → org) would now select a different row. Returns `None` when the
/// link is null (env-minted, a no-config method, or pre-dating the link), or the
/// config has since been disabled/removed, or (defence-in-depth) points at a
/// config key outside `keys` (the connection's provider and its vendor group).
/// The guard keeps a mislinked FK from ever handing one vendor's client secret
/// to another vendor's token endpoint; a Gmail connection may use the `google`
/// group row, never an `atlassian` one. It only ever excludes corrupt data.
/// Shared across editions: workspace-tier links exist in OSS; org
/// rows simply never exist there.
pub async fn find_app_config_by_connection(
    pool: &PgPool,
    connection_id: &str,
    keys: &[&str],
) -> Result<Option<AppConfigRow>> {
    sqlx::query_as::<_, AppConfigRow>(
        r#"SELECT ac.id, COALESCE(ac.organization_id, (SELECT w.organization_id FROM vaults w WHERE w.id = ac.vault_id)) AS owner_org_id, ac.settings, ac.credentials FROM app_configs ac
           JOIN app_connections c ON c.app_config_id = ac.id
           WHERE c.id = $1 AND c.deleted_at IS NULL AND ac.provider = ANY($2) AND ac.enabled = true
           LIMIT 1"#,
    )
    .bind(connection_id)
    .bind(keys)
    .fetch_optional(pool)
    .await
    .context("querying app_config by connection provenance link")
}

// ── App connection queries ─────────────────────────────────────────────

/// The encrypted credentials of the connection a derived connection is
/// built on, while that source is still connected. The source must be in the SAME vault as the derived connection
/// (both vault rows, same vault, same organization). For an agent on its
/// vault's profile a key borrowed from another vault, or from an
/// organization-level source, is a credential from outside the vault, so it
/// is not lent and the connection reads as unavailable. The data move gives
/// a borrowing connection its own copy when the two land in different
/// vaults, so a feature that later shares one vault's installation with
/// another must copy it too, or change this fence on purpose. Returns the
/// source's id, organization and credentials (the owner they are sealed for,
/// and the value).
pub async fn find_source_connection_credentials_in_vault(
    pool: &PgPool,
    connection_id: &str,
) -> Result<Option<(String, String, String)>> {
    sqlx::query_as::<_, (String, String, String)>(
        r#"SELECT s.id, COALESCE(s.organization_id, w.organization_id), s.credentials
           FROM app_connections c
           JOIN app_connections s ON s.id = c.source_connection_id
           JOIN vaults w ON w.id = c.vault_id
           WHERE c.id = $1 AND c.deleted_at IS NULL AND s.deleted_at IS NULL
             AND s.status = 'connected' AND s.credentials IS NOT NULL AND s.enabled
             AND s.provider = c.provider AND s.source_connection_id IS NULL
             AND c.vault_id IS NOT NULL AND s.vault_id = c.vault_id
             AND COALESCE(s.organization_id, w.organization_id) = w.organization_id"#,
    )
    .bind(connection_id)
    .fetch_optional(pool)
    .await
    .context("querying vault source connection credentials")
}

/// A credential snapshot, never serialized or logged.
#[derive(FromRow)]
pub struct TestableConnection {
    pub id: String,
    pub scope: String,
    pub organization_id: String,
    pub credentials: String,
}

/// Tenant membership and both scope arms are fenced in SQL, not fetch-then-check.
pub async fn find_testable_connection(
    pool: &PgPool,
    user_id: &str,
    workspace_id: Option<&str>,
    organization_id: Option<&str>,
    id: &str,
) -> Result<Option<TestableConnection>> {
    sqlx::query_as::<_, TestableConnection>(
        r#"SELECT c.id, c.scope, COALESCE(w.organization_id, c.organization_id) AS organization_id, c.credentials
           FROM app_connections c LEFT JOIN vaults w ON w.id = $2
           JOIN organization_members m ON m.organization_id = COALESCE(w.organization_id, c.organization_id)
           WHERE c.id = $3 AND m.user_id = $1 AND m.status <> 'suspended'
             AND c.provider = 'postgres' AND c.status = 'connected' AND c.credentials IS NOT NULL
             AND c.deleted_at IS NULL
             AND (($2 IS NOT NULL AND c.scope = 'workspace' AND c.vault_id = w.id
                   AND (c.organization_id IS NULL OR c.organization_id = w.organization_id))
               OR ($2 IS NULL AND c.scope = 'organization' AND c.organization_id = $4
                   AND c.vault_id IS NULL))"#,
    )
    .bind(user_id)
    .bind(workspace_id)
    .bind(id)
    .bind(organization_id)
    .fetch_optional(pool)
    .await
    .context("finding testable connection")
}

/// Update only the credential snapshot tested, with membership rechecked and an
/// audit row in the same statement. A reconnect/move/delete race cannot bless a
/// different credential. Zero updated rows is intentionally harmless.
pub async fn record_connection_test(
    pool: &PgPool,
    user_id: &str,
    workspace_id: Option<&str>,
    row: &TestableConnection,
    superuser: bool,
) -> Result<()> {
    sqlx::query(
        r#"WITH updated AS (
          UPDATE app_connections c
          SET metadata = COALESCE(c.metadata, '{}'::jsonb) || jsonb_build_object('superuser', $7::boolean),
              updated_at = now()
          FROM organization_members m
          WHERE c.id = $3 AND c.credentials = $4 AND c.scope = $5
            AND m.organization_id = $6 AND m.user_id = $1 AND m.status <> 'suspended'
            AND c.provider = 'postgres' AND c.status = 'connected'
            AND (($2::text IS NOT NULL AND c.scope = 'workspace' AND c.vault_id = $2
                  AND (c.organization_id IS NULL OR c.organization_id = $6)
                  AND EXISTS (SELECT 1 FROM vaults w WHERE w.id = $2 AND w.organization_id = $6))
              OR ($2::text IS NULL AND c.scope = 'organization' AND c.organization_id = $6 AND c.vault_id IS NULL))
            AND (c.metadata->'superuser') IS DISTINCT FROM to_jsonb($7::boolean)
          RETURNING c.id, c.scope
        ) INSERT INTO audit_logs
          (id, vault_id, organization_id, user_id, user_email, action, service, status, source, metadata, created_at)
          SELECT gen_random_uuid()::text, CASE WHEN updated.scope = 'workspace' THEN $2 ELSE NULL END,
                 $6, $1, u.email, 'update', 'app-connection', 'success', 'api',
                 jsonb_build_object('connectionId', updated.id, 'superuser', $7::boolean), now()
          FROM updated JOIN users u ON u.id = $1"#,
    ).bind(user_id).bind(workspace_id).bind(&row.id).bind(&row.credentials)
        .bind(&row.scope).bind(&row.organization_id).bind(superuser)
        .execute(pool).await.context("recording connection test")?;
    Ok(())
}

/// An app connection row from the `app_connections` table.
#[derive(Debug, Clone, Default, PartialEq, FromRow, serde::Serialize, serde::Deserialize)]
pub struct AppConnectionRow {
    pub id: String,
    pub provider: String,
    /// "organization" | "workspace": the connection's level, so an app
    /// target scoped to "all connections at level L" can match by it.
    pub scope: String,
    /// The connection's organization (its own, or its workspace's): the
    /// owner its `credentials` are sealed for.
    pub owner_org_id: String,
    pub credentials: Option<String>,
    pub label: Option<String>,
    pub metadata: Option<serde_json::Value>,
    pub access_limit: Option<serde_json::Value>,
    /// The vault the connection is in. `None` for an organization-level
    /// connection. Read by [`within_vault`]. Defaulted so a cached entry
    /// written before the field reads as no vault, which fails the guard.
    /// The column is `vault_id`. The cached form keeps the field's own name.
    #[sqlx(rename = "vault_id")]
    #[serde(default)]
    pub workspace_id: Option<String>,
    /// Set when the row was selected for a vault-only connect (an agent on
    /// its vault's profile). The borrowed GitHub App key and
    /// the injection cache key follow it, so a mint made for an agent with
    /// no profile row is never served to a vault-only one. Not a column.
    #[sqlx(skip)]
    #[serde(default)]
    pub vault_only: bool,
    /// The person allowed this connection's credential over plain `http://`
    /// Off by default; an entry cached before the field existed
    /// reads as off, which refuses (fails closed).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_plain_http: bool,
}

/// Find all connected app connections for a given workspace.
pub async fn find_app_connections_by_workspace(
    pool: &PgPool,
    workspace_id: &str,
) -> Result<Vec<AppConnectionRow>> {
    sqlx::query_as::<_, AppConnectionRow>(
        r#"SELECT c.id, c.provider, c.scope, COALESCE(c.organization_id, (SELECT w.organization_id FROM vaults w WHERE w.id = c.vault_id)) AS owner_org_id, c.credentials, c.label, c.metadata, NULL::jsonb AS access_limit, c.vault_id, c.allow_plain_http
           FROM app_connections c WHERE c.vault_id = $1 AND c.status = 'connected' AND c.enabled AND c.deleted_at IS NULL"#,
    )
    .bind(workspace_id)
    .fetch_all(pool)
    .await
    .context("querying app_connections by vault_id")
}

/// The connected organization-level app connections of `organization_id`
/// among `ids`: the items shared with a vault. An id of another
/// organization, or of a vault's own row, finds nothing.
pub async fn find_org_app_connections_by_ids(
    pool: &PgPool,
    organization_id: &str,
    ids: &[String],
) -> Result<Vec<AppConnectionRow>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    sqlx::query_as::<_, AppConnectionRow>(ORG_CONNECTIONS_BY_IDS_SQL)
        .bind(organization_id)
        .bind(ids)
        .fetch_all(pool)
        .await
        .context("querying shared app_connections by id")
}

/// The organization connections' read. `$filter` is what follows the
/// organization fence in the `WHERE`.
macro_rules! org_connection_sql {
    ($filter:literal) => {
        concat!(
            "SELECT id, provider, scope, organization_id AS owner_org_id, credentials, label, metadata,
                  NULL::jsonb AS access_limit, vault_id, allow_plain_http
           FROM app_connections
           WHERE organization_id = $1 AND scope = 'organization'",
            $filter
        )
    };
}

const ORG_CONNECTIONS_BY_IDS_SQL: &str = org_connection_sql!(
    " AND vault_id IS NULL
             AND status = 'connected' AND enabled AND deleted_at IS NULL AND id = ANY($2)"
);

/// A connected app connection as the agent-facing guidance sees it: never its
/// credential or label, only what decides whether an agent could be switched
/// on for it.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct GuidanceConnectionRow {
    pub id: String,
    pub provider: String,
    /// "organization" | "workspace".
    pub scope: String,
    /// The provider refused the stored refresh token: only a reconnect revives
    /// it, so switching an agent on for it would not help.
    pub reauth_required: bool,
}

/// The connected accounts of `providers` in `workspace_id` itself, fenced by the
/// vault and its organization in the query. What an agent on its vault's
/// profile is told about, so it is never pointed at an account outside its
/// vault.
pub async fn find_guidance_connections_in_vault(
    pool: &PgPool,
    workspace_id: &str,
    organization_id: &str,
    providers: &[&str],
) -> Result<Vec<GuidanceConnectionRow>> {
    sqlx::query_as::<_, GuidanceConnectionRow>(
        r#"SELECT c.id, c.provider, c.scope, (c.reauth_required_at IS NOT NULL) AS reauth_required
           FROM app_connections c
           JOIN vaults w ON w.id = c.vault_id AND w.organization_id = $2
           WHERE c.status = 'connected' AND c.provider = ANY($3)
             AND c.vault_id = $1 AND c.deleted_at IS NULL
           ORDER BY c.connected_at"#,
    )
    .bind(workspace_id)
    .bind(organization_id)
    .bind(providers)
    .fetch_all(pool)
    .await
    .context("querying vault guidance app_connections")
}

/// A connected connection's stored credential, as the refresh re-reads it
/// under its lock (see [`find_connected_app_credentials`]).
#[derive(Debug, Clone, FromRow)]
pub struct StoredConnectionCredentials {
    /// The encrypted credential exactly as stored: the compare-and-set
    /// version for [`replace_app_connection_credentials`] and
    /// [`mark_app_connection_reauth_required`].
    pub credentials: String,
    /// The connection's organization: the owner `credentials` are sealed for.
    pub owner_org_id: String,
    /// The provider already refused this credential's refresh token
    /// (`reauth_required_at` is set), so only the user reconnecting revives it.
    pub reauth_required: bool,
}

/// The stored credential of a connection that is still connected, or `None`
/// when the row is gone, disconnected, or holds no credentials.
///
/// The refresh path re-reads through this inside its lock: the connection row
/// the caller resolved from can be a cached copy up to a minute old, and only
/// the current value says whether another instance already refreshed it.
pub async fn find_connected_app_credentials<'e, E>(
    executor: E,
    connection_id: &str,
) -> Result<Option<StoredConnectionCredentials>>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_as::<_, StoredConnectionCredentials>(
        r#"SELECT c.credentials, (c.reauth_required_at IS NOT NULL) AS reauth_required,
                  COALESCE(c.organization_id, (SELECT w.organization_id FROM vaults w WHERE w.id = c.vault_id)) AS owner_org_id
           FROM app_connections c
           WHERE id = $1 AND status = 'connected' AND credentials IS NOT NULL AND deleted_at IS NULL"#,
    )
    .bind(connection_id)
    .fetch_optional(executor)
    .await
    .context("reading app_connection credentials")
}

/// Replace a connection's encrypted credentials, but only while the row still
/// holds `expected`, the ciphertext the refresh was computed from.
///
/// A credential the provider just accepted supersedes any earlier refusal,
/// so the write also clears `reauth_required_at`: a suspended installation
/// that was unsuspended, or a disabled key that was re-enabled, stops reading
/// "Needs reconnect" the moment a mint succeeds again (the dashboard's own
/// credential write, `reconnectConnection`, does the same).
///
/// Returns whether the write landed. `false` means the row moved underneath
/// the refresh (a reconnect wrote a fresh pair, a disconnect cleared it, or a
/// delete removed it), and the newer state wins: a plain overwrite here is how
/// a slow refresh used to resurrect a credential the user had just replaced.
///
/// A landed write is a rotation: `rotated_at` moves, and one audit row
/// (`rotate`) is written in the same statement, with actor kind `service`
/// and service actor `gateway`. The user columns name the organization's
/// earliest active owner only because they are required: never the agent's
/// person, and no reader presents them as the actor. An organization with
/// no active owner gets the write and no row.
pub async fn replace_app_connection_credentials<'e, E>(
    executor: E,
    connection_id: &str,
    expected: &str,
    encrypted_credentials: &str,
) -> Result<bool>
where
    E: sqlx::PgExecutor<'e>,
{
    let result = sqlx::query(
        r#"WITH updated AS (
             UPDATE app_connections c
             SET credentials = $1, reauth_required_at = NULL, rotated_at = now(), updated_at = now()
             WHERE c.id = $2 AND c.credentials = $3
             RETURNING c.id, c.scope, c.vault_id,
                       COALESCE(c.organization_id,
                                (SELECT w.organization_id FROM vaults w WHERE w.id = c.vault_id)) AS org_id
           ), audited AS (
             INSERT INTO audit_logs
               (id, vault_id, organization_id, user_id, user_email, action, service, status,
                source, metadata, actor_kind, service_actor, created_at)
             SELECT gen_random_uuid()::text,
                    CASE WHEN u.scope = 'workspace' THEN u.vault_id ELSE NULL END,
                    u.org_id, o.user_id, o.user_email, 'rotate', 'app-connection', 'success',
                    'app', jsonb_build_object('itemId', u.id), 'service', 'gateway', now()
             FROM updated u
             CROSS JOIN LATERAL (
               SELECT m.user_id, m.user_email FROM organization_members m
               WHERE m.organization_id = u.org_id AND m.role = 'owner' AND m.status <> 'suspended'
               ORDER BY m.created_at, m.user_id LIMIT 1
             ) o
             RETURNING 1
           )
           SELECT (SELECT count(*) FROM updated) AS written,
                  (SELECT count(*) FROM audited) AS audited,
                  (SELECT org_id FROM updated LIMIT 1) AS org_id"#,
    )
    .bind(encrypted_credentials)
    .bind(connection_id)
    .bind(expected)
    .fetch_one(executor)
    .await
    .context("replacing app_connection credentials")?;
    warn_if_unaudited(&result, connection_id);
    let written: i64 = result.get("written");
    Ok(written == 1)
}

/// Take the transaction-scoped lock that serializes every refresh of one
/// connection across all gateway instances sharing this database.
///
/// Waits at most `wait_ms` (a `lock_timeout` local to this transaction, so it
/// never outlives it); `Ok(false)` means the wait ran out and the caller should
/// give up on refreshing rather than queue. The lock is released by the
/// transaction's commit or rollback (including the rollback a dropped
/// transaction queues), so it cannot leak past the connection's return to the
/// pool.
pub async fn lock_app_connection_refresh(
    conn: &mut sqlx::PgConnection,
    connection_id: &str,
    wait_ms: u64,
) -> Result<bool> {
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(format!("{wait_ms}ms"))
        .execute(&mut *conn)
        .await
        .context("setting the refresh lock timeout")?;
    let locked = sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('app-connection-refresh:' || $1, 0))",
    )
    .bind(connection_id)
    .execute(&mut *conn)
    .await;
    match locked {
        Ok(_) => Ok(true),
        // 55P03 lock_not_available: the bounded wait ran out.
        Err(sqlx::Error::Database(e)) if e.code().as_deref() == Some("55P03") => Ok(false),
        Err(e) => Err(e).context("taking the app_connection refresh lock"),
    }
}

/// Record on a database connection's metadata whether its stored role logs
/// in with superuser powers (a superuser, or a role that reaches the
/// server's own files and programs), which the dashboard warns about: such a
/// role can reach past the statement checks the gateway applies. The row is
/// written only when the stored value differs, so a session start on an
/// unchanged connection updates nothing. The authorized credential snapshot
/// and tenant fence prevent a stale CONNECT-cache entry from stamping a
/// reconnected, moved, disconnected or repurposed row.
pub async fn record_app_connection_superuser<'e, E>(
    executor: E,
    expected: &AppConnectionRow,
    workspace_id: &str,
    organization_id: &str,
    superuser: bool,
) -> Result<()>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query(
        r#"UPDATE app_connections c
              SET metadata = jsonb_set(COALESCE(c.metadata, '{}'::jsonb), '{superuser}', to_jsonb($2::boolean))
            WHERE c.id = $1 AND c.credentials = $3 AND c.provider = $4 AND c.scope = $5
              AND c.status = 'connected'
              AND EXISTS (SELECT 1 FROM vaults w WHERE w.id = $6 AND w.organization_id = $7)
              AND ((c.scope = 'workspace' AND c.vault_id = $6
                    AND (c.organization_id IS NULL OR c.organization_id = $7))
                OR (c.scope = 'organization' AND c.organization_id = $7 AND c.vault_id IS NULL))
              AND COALESCE((c.metadata->>'superuser')::boolean, false) IS DISTINCT FROM $2"#,
    )
    .bind(&expected.id)
    .bind(superuser)
    .bind(&expected.credentials)
    .bind(&expected.provider)
    .bind(&expected.scope)
    .bind(workspace_id)
    .bind(organization_id)
    .execute(executor)
    .await
    .context("recording app_connection superuser")?;
    Ok(())
}

/// Record that the provider refused the refresh token of `expected`, only
/// while that credential is still stored: a reconnect that landed meanwhile
/// is never flagged. The connection stays `connected` (it is still the user's
/// account, attached to the same agents and rules); any reconnect clears the
/// flag. `false` = not flagged because the credential changed.
pub async fn mark_app_connection_reauth_required<'e, E>(
    executor: E,
    connection_id: &str,
    expected: &str,
) -> Result<bool>
where
    E: sqlx::PgExecutor<'e>,
{
    let done = sqlx::query(
        r#"UPDATE app_connections SET reauth_required_at = COALESCE(reauth_required_at, now())
           WHERE id = $1 AND credentials = $2"#,
    )
    .bind(connection_id)
    .bind(expected)
    .execute(executor)
    .await
    .context("marking app_connection reauth required")?;
    Ok(done.rows_affected() == 1)
}

/// Record what an approved request's upstream answered (the gateway's
/// `summary::outcome::RequestResult`) on its approval's request-log row, as
/// `extra_data.approval_result`, keeping every other key (the telemetry
/// update that stamps "approval_approved" merges the same way, so the two
/// writes land in either order). Only an approval's row is touched.
/// `true` = written.
pub async fn record_approval_result<'e, E>(
    executor: E,
    log_id: &str,
    result: &serde_json::Value,
) -> Result<bool>
where
    E: sqlx::PgExecutor<'e>,
{
    let done = sqlx::query(
        r#"UPDATE request_logs
           SET extra_data = COALESCE(extra_data, '{}'::jsonb)
                            || jsonb_build_object('approval_result', $2::jsonb)
           WHERE id = $1
             AND extra_data ->> 'decision' IN ('approval_pending', 'approval_approved')"#,
    )
    .bind(log_id)
    .bind(Json(result))
    .execute(executor)
    .await
    .context("recording an approved request's result")?;
    Ok(done.rows_affected() == 1)
}

/// Record that the GitHub organization `org` refused this connection's token,
/// as `entry` (the gateway's `github_org_access::OrgAccessEntry`), under
/// `metadata.githubOrgAccess.<org>`, keeping every other metadata key. A
/// refusal identical to the stored one rewrites nothing. Only a connected
/// connection is touched. `true` = a row was written.
pub async fn record_github_org_access<'e, E>(
    executor: E,
    connection_id: &str,
    org: &str,
    entry: &serde_json::Value,
) -> Result<bool>
where
    E: sqlx::PgExecutor<'e>,
{
    let done = sqlx::query(
        r#"UPDATE app_connections
           SET metadata = jsonb_set(
                 CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END,
                 '{githubOrgAccess}',
                 CASE WHEN jsonb_typeof(metadata -> 'githubOrgAccess') = 'object'
                      THEN metadata -> 'githubOrgAccess' ELSE '{}'::jsonb END
                 || jsonb_build_object($2::text, $3::jsonb)
               ),
               updated_at = now()
           WHERE id = $1 AND status = 'connected'
             AND (metadata -> 'githubOrgAccess' -> $2::text) IS DISTINCT FROM $3::jsonb
             -- Bounded: an already-recorded org may change, but no more than
             -- 50 organizations are ever tracked per connection.
             AND (
               metadata -> 'githubOrgAccess' ? $2::text
               OR jsonb_typeof(metadata -> 'githubOrgAccess') IS DISTINCT FROM 'object'
               OR (SELECT count(*) FROM jsonb_object_keys(metadata -> 'githubOrgAccess')) < 50
             )"#,
    )
    .bind(connection_id)
    .bind(org)
    .bind(entry)
    .execute(executor)
    .await
    .context("recording github org access")?;
    Ok(done.rows_affected() == 1)
}

/// Clear the refusal recorded for `org` once a request proved it stale, but
/// only while the stored entry is still `expected`, the one the proof was
/// checked against: a newer refusal recorded meanwhile stays. `false` when
/// nothing (or something else) is recorded for `org`.
pub async fn clear_github_org_access<'e, E>(
    executor: E,
    connection_id: &str,
    org: &str,
    expected: &serde_json::Value,
) -> Result<bool>
where
    E: sqlx::PgExecutor<'e>,
{
    let done = sqlx::query(
        r#"UPDATE app_connections
           SET metadata = CASE
                 WHEN (metadata -> 'githubOrgAccess') - $2::text = '{}'::jsonb
                   THEN metadata - 'githubOrgAccess'
                 ELSE metadata #- ARRAY['githubOrgAccess', $2::text]
               END,
               updated_at = now()
           WHERE id = $1 AND metadata -> 'githubOrgAccess' -> $2::text = $3::jsonb"#,
    )
    .bind(connection_id)
    .bind(org)
    .bind(expected)
    .execute(executor)
    .await
    .context("clearing github org access")?;
    Ok(done.rows_affected() == 1)
}

// ── Vault connection queries ────────────────────────────────────────────

/// Find a vault connection for a workspace + provider pair.
pub async fn find_external_source(
    pool: &PgPool,
    workspace_id: &str,
    provider: &str,
) -> Result<Option<ExternalSourceRow>> {
    sqlx::query_as::<_, ExternalSourceRow>(
        r#"SELECT v.id, v.provider, v.name, v.status, v.connection_data,
                  v.xmin::text::bigint AS generation, w.organization_id
           FROM external_sources v JOIN vaults w ON w.id = v.vault_id
           WHERE v.vault_id = $1 AND v.provider = $2 LIMIT 1"#,
    )
    .bind(workspace_id)
    .bind(provider)
    .fetch_optional(pool)
    .await
    .context("querying external_sources by vault_id + provider")
}

/// The current generation of a workspace's vault connection, or `None` when
/// the connection no longer exists (it was disconnected).
///
/// The cheap freshness probe behind every cached vault session: one indexed
/// point read on the `(workspace_id, provider)` unique key, no payload.
pub async fn find_external_source_generation(
    pool: &PgPool,
    workspace_id: &str,
    provider: &str,
) -> Result<Option<ExternalSourceGeneration>> {
    sqlx::query_scalar::<_, ExternalSourceGeneration>(
        r#"SELECT xmin::text::bigint FROM external_sources
           WHERE vault_id = $1 AND provider = $2 LIMIT 1"#,
    )
    .bind(workspace_id)
    .bind(provider)
    .fetch_optional(pool)
    .await
    .context("querying external_sources generation")
}

/// The owner of a workspace's vault connection values: the workspace's
/// organization and the row's id, or a fresh id when no row exists yet (the
/// pairing inserts with it, see [`upsert_external_source`]). `None` when
/// the workspace does not exist.
pub async fn find_external_source_owner(
    pool: &PgPool,
    workspace_id: &str,
    provider: &str,
) -> Result<Option<(String, String)>> {
    sqlx::query_as::<_, (String, String)>(
        r#"SELECT w.organization_id, COALESCE(v.id, gen_random_uuid()::text)
           FROM vaults w
           LEFT JOIN external_sources v ON v.vault_id = w.id AND v.provider = $2
           WHERE w.id = $1 LIMIT 1"#,
    )
    .bind(workspace_id)
    .bind(provider)
    .fetch_optional(pool)
    .await
    .context("querying vault connection owner")
}

/// Upsert a vault connection (insert or update on workspace_id + provider
/// conflict). A new row takes `id`, the id its values were sealed for
/// ([`find_external_source_owner`]). Refuses, writing nothing, when the row that
/// exists has another id (a concurrent pairing inserted first), since the
/// values were sealed for `id`. Returns the written row's new generation.
pub async fn upsert_external_source(
    pool: &PgPool,
    id: &str,
    workspace_id: &str,
    provider: &str,
    status: &str,
    connection_data: Option<&serde_json::Value>,
) -> Result<ExternalSourceGeneration> {
    sqlx::query_scalar::<_, ExternalSourceGeneration>(
        r#"INSERT INTO external_sources (id, vault_id, provider, status, connection_data, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
           ON CONFLICT (vault_id, provider)
           DO UPDATE SET status = $4, connection_data = $5, updated_at = NOW()
           WHERE external_sources.id = $1
           RETURNING xmin::text::bigint"#,
    )
    .bind(id)
    .bind(workspace_id)
    .bind(provider)
    .bind(status)
    .bind(connection_data)
    .fetch_optional(pool)
    .await
    .context("upserting external_sources")?
    .context("vault connection changed during pairing; try again")
}

/// Update only the connection_data JSON for an existing vault connection.
/// Returns the row's new generation, or `None` when no row exists (the
/// connection was disconnected).
pub async fn update_external_source_data(
    pool: &PgPool,
    workspace_id: &str,
    provider: &str,
    connection_data: &serde_json::Value,
) -> Result<Option<ExternalSourceGeneration>> {
    sqlx::query_scalar::<_, ExternalSourceGeneration>(
        r#"UPDATE external_sources SET connection_data = $3, updated_at = NOW()
           WHERE vault_id = $1 AND provider = $2
           RETURNING xmin::text::bigint"#,
    )
    .bind(workspace_id)
    .bind(provider)
    .bind(connection_data)
    .fetch_optional(pool)
    .await
    .context("updating external_sources connection_data")
}

/// Delete a vault connection for a workspace + provider pair.
pub async fn delete_external_source(
    pool: &PgPool,
    workspace_id: &str,
    provider: &str,
) -> Result<()> {
    sqlx::query(r#"DELETE FROM external_sources WHERE vault_id = $1 AND provider = $2"#)
        .bind(workspace_id)
        .bind(provider)
        .execute(pool)
        .await
        .context("deleting external_sources")?;
    Ok(())
}

#[cfg(test)]
mod agent_access_tests {
    use super::{resolve_access, AgentAccess, BrokenLink};

    /// An agent on vault `v1`.
    fn agent(row: bool, profile: Option<&str>, vault: Option<&str>) -> AgentAccess {
        resolve_access(row, profile, vault, "v1")
    }

    #[test]
    fn no_profile_row_has_no_access() {
        assert_eq!(
            agent(false, None, None),
            AgentAccess::Broken(BrokenLink::NoProfileRow)
        );
    }

    #[test]
    fn a_profile_on_the_agents_vault_resolves() {
        assert_eq!(
            agent(true, Some("p1"), Some("v1")),
            AgentAccess::Profile("p1".into())
        );
    }

    /// Every broken link fails closed.
    /// A link into another organization reaches here as a missing profile
    /// or link: the query's joins are fenced by the agent's organization.
    #[test]
    fn every_broken_link_fails_closed() {
        for (row, want) in [
            (agent(true, None, None), BrokenLink::ProfileGone),
            (agent(true, None, Some("v1")), BrokenLink::ProfileGone),
            (agent(true, Some("p1"), None), BrokenLink::VaultLinkGone),
            (
                agent(true, Some("p1"), Some("v2")),
                BrokenLink::VaultMismatch,
            ),
        ] {
            assert_eq!(row, AgentAccess::Broken(want));
        }
    }
}

/// The organization connection read is built by a macro. Its expansion
/// is pinned to the exact text the read had as a literal before
/// (its byte length and a 64-bit FNV-1a digest, taken from that literal),
/// so sharing the columns changed no byte the database is sent. Re-pinned
/// twice since: when the always-NULL column alias was renamed to
/// `access_limit` (2 bytes shorter, same columns), and when the column
/// `workspace_id` became `vault_id` (4 bytes shorter each time it is named:
/// once in the first read, twice in the second).
#[cfg(test)]
mod org_connection_sql_tests {
    use super::ORG_CONNECTIONS_BY_IDS_SQL;

    fn fnv1a64(text: &str) -> u64 {
        text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0000_0100_0000_01b3)
        })
    }

    #[test]
    fn the_shared_items_read_is_byte_equal_to_its_old_literal() {
        assert_eq!(ORG_CONNECTIONS_BY_IDS_SQL.len(), 372);
        assert_eq!(fnv1a64(ORG_CONNECTIONS_BY_IDS_SQL), 0xf26f_a8cd_d400_44ef);
    }
}

#[cfg(test)]
mod within_vault_tests {
    use super::{within_vault, AppConnectionRow, SecretRow};

    fn secret(id: &str, vault: Option<&str>) -> SecretRow {
        SecretRow {
            id: id.into(),
            workspace_id: vault.map(str::to_string),
            ..Default::default()
        }
    }

    fn connection(id: &str, vault: Option<&str>) -> AppConnectionRow {
        AppConnectionRow {
            id: id.into(),
            workspace_id: vault.map(str::to_string),
            ..Default::default()
        }
    }

    #[test]
    fn keeps_the_vaults_own_secrets_only() {
        let mut rows = vec![
            secret("own", Some("v1")),
            secret("other-vault", Some("v2")),
            secret("org-level", None),
        ];
        within_vault(&mut rows, "v1", &[]);
        let ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["own"]);
    }

    #[test]
    fn keeps_the_vaults_own_connections_only() {
        let mut rows = vec![
            connection("org-level", None),
            connection("own", Some("v1")),
            connection("other-vault", Some("v2")),
        ];
        within_vault(&mut rows, "v1", &[]);
        let ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["own"]);
    }

    /// An organization-level row has no vault, so it never passes, even
    /// for an empty vault id.
    #[test]
    fn an_organization_row_never_passes() {
        let mut rows = vec![secret("org-level", None)];
        within_vault(&mut rows, "", &[]);
        assert!(rows.is_empty());
    }

    fn shared(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|s| (*s).to_string()).collect()
    }

    /// An organization row shared with the vault stays, one that is not
    /// shared goes.
    #[test]
    fn keeps_an_organization_row_shared_with_the_vault() {
        let mut rows = vec![
            secret("own", Some("v1")),
            secret("shared", None),
            secret("not-shared", None),
        ];
        within_vault(&mut rows, "v1", &shared(&["shared"]));
        let ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["own", "shared"]);
    }

    #[test]
    fn keeps_an_organization_connection_shared_with_the_vault() {
        let mut rows = vec![connection("shared", None), connection("not-shared", None)];
        within_vault(&mut rows, "v1", &shared(&["shared"]));
        let ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["shared"]);
    }

    /// A shared id that is another vault's own row never brings that row
    /// in: only a row with no vault can pass as shared.
    #[test]
    fn a_shared_id_never_brings_in_another_vaults_row() {
        let mut rows = vec![secret("theirs", Some("v2"))];
        within_vault(&mut rows, "v1", &shared(&["theirs"]));
        assert!(rows.is_empty());
    }
}

//! Direct database access via SQLx.
//!
//! Used when `DATABASE_URL` is set to query the PostgreSQL database directly.
//! The gateway writes only what it refreshes or records itself (app
//! connection credentials, a secret's rotated value, its own logs and the
//! session's last use); the API writes everything else.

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

/// What started an agent session: a person, or an identity (a machine or a
/// device). Read from the lookup's starter columns, so a session is never
/// held with no starter or with a mix of two.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Starter {
    /// A person, by hand or through their key.
    Person { user_id: String },
    /// A machine identity. It reaches its own vault, which the lookup
    /// already checked.
    Machine { identity_id: String, paused: bool },
    /// A person's device. It reaches what its person can use now.
    Device {
        identity_id: String,
        user_id: String,
        paused: bool,
    },
}

impl Starter {
    /// The starter the lookup's columns name: the account behind the
    /// session, its identity, whether that identity is a machine (it has a
    /// vault), and whether it is paused. Each kind is read from its own
    /// columns, never guessed from a missing one: a machine has a vault and
    /// no account, a device has an account and no vault. `None` for every
    /// other mix (nobody at all, an identity's facts with no identity, a
    /// machine with an account, a device with none), so a session whose
    /// starter is unclear is never read as one that reaches its vault.
    fn from_columns(
        user_id: Option<String>,
        identity_id: Option<String>,
        identity_is_machine: bool,
        identity_paused: bool,
    ) -> Option<Self> {
        match (user_id, identity_id, identity_is_machine) {
            (Some(user_id), None, false) if !identity_paused => Some(Self::Person { user_id }),
            (None, Some(identity_id), true) => Some(Self::Machine {
                identity_id,
                paused: identity_paused,
            }),
            (Some(user_id), Some(identity_id), false) => Some(Self::Device {
                identity_id,
                user_id,
                paused: identity_paused,
            }),
            _ => None,
        }
    }

    /// The starter's kind, for the log. Never an id or a name.
    #[must_use]
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Person { .. } => "person",
            Self::Machine { .. } => "machine",
            Self::Device { .. } => "device",
        }
    }

    /// The id of the identity that started the session, for the log, so a
    /// refusal says which identity is paused. `None` for a person. Never
    /// the identity's name.
    #[must_use]
    pub fn identity_id(&self) -> Option<&str> {
        match self {
            Self::Person { .. } => None,
            Self::Machine { identity_id, .. } | Self::Device { identity_id, .. } => {
                Some(identity_id)
            }
        }
    }
}

/// A person with no id, who can use nothing: what a row built by hand in a
/// test starts from. It must stay the starter that reaches nothing: never
/// an identity, which could be read as one that is on.
impl Default for Starter {
    fn default() -> Self {
        Self::Person {
            user_id: String::new(),
        }
    }
}

/// Read by hand, so that columns naming no starter fail the read. A derive
/// would need a default, and a default starter is a session nobody checks.
impl<'r> FromRow<'r, sqlx::postgres::PgRow> for Starter {
    fn from_row(row: &'r sqlx::postgres::PgRow) -> sqlx::Result<Self> {
        Self::from_columns(
            row.try_get("starter_user_id")?,
            row.try_get("identity_id")?,
            row.try_get("identity_is_machine")?,
            row.try_get("identity_paused")?,
        )
        .ok_or_else(|| sqlx::Error::Decode("an agent session's columns name no starter".into()))
    }
}

/// An agent session, from the `agent_sessions` table, with its vault's
/// access profile. Only a session that is not ended and not expired, whose
/// starter still exists, is ever read into one.
#[derive(Debug, Default, FromRow)]
pub struct SessionRow {
    pub id: String,
    pub name: String,
    /// The session's vault. The column is `vault_id`.
    #[sqlx(rename = "vault_id")]
    pub workspace_id: String,
    pub organization_id: String,
    /// The profile the vault's link names, whether or not it still exists.
    /// `None`: the vault has no profile link in its organization.
    pub linked_profile_id: Option<String>,
    /// That profile, when it is in the session's own organization. `None`
    /// with `linked_profile_id` set is a broken link.
    pub profile_id: Option<String>,
    /// The id inside the session's `oc_agent_` token. Safe to log and to
    /// cache.
    pub token_id: String,
    /// When the session stops, in milliseconds since the epoch. `None` for
    /// one that stops only when it is ended.
    pub expires_at_ms: Option<i64>,
    /// When the session's organization ends unless a person claims it, in
    /// milliseconds since the epoch. `None` for every organization a person
    /// has. Set for an account an agent made by itself: its sessions send
    /// only calls that carry a credential of their own (`proxy::unclaimed`).
    pub unclaimed_until_ms: Option<i64>,
    /// What started the session. It works only while its starter may use
    /// its vault: the caller asks (`starter_may_use_vault`, which takes this
    /// row whole).
    #[sqlx(flatten)]
    pub starter: Starter,
}

/// A session found by its token's id, with what is needed to check the
/// secret. The caller compares the hash: this row alone proves nothing
/// about who is asking.
#[derive(FromRow)]
pub struct SessionTokenRow {
    #[sqlx(flatten)]
    pub session: SessionRow,
    /// Hex HMAC-SHA256 of the whole token under the pepper.
    pub secret_hash: String,
    /// Whether `last_used_at` is empty or more than a minute old.
    pub touch_due: bool,
}

// Written by hand: the derived form would print the stored hash.
impl std::fmt::Debug for SessionTokenRow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SessionTokenRow")
            .field("session", &self.session)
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

/// How a session's access resolves: through its vault's profile, or not at
/// all. A vault with no profile link, or a broken one, gives no access.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionAccess {
    /// The vault's profile: rules naming it apply to the session.
    Profile(String),
    /// The vault has no profile link, or the profile it names is gone or in
    /// another organization. Fail closed.
    Broken(BrokenLink),
}

/// Why a profile link is broken, for the operator's log line only. Never
/// sent to the agent: it is refused like an unknown token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrokenLink {
    /// The vault has no profile link in the session's organization.
    VaultLinkGone,
    /// The linked profile is gone, or it is in another organization.
    ProfileGone,
}

impl BrokenLink {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::VaultLinkGone => "vault_link_gone",
            Self::ProfileGone => "profile_gone",
        }
    }
}

impl SessionRow {
    /// The path this session resolves on: its vault's profile.
    #[must_use]
    pub fn access(&self) -> SessionAccess {
        resolve_access(
            self.linked_profile_id.as_deref(),
            self.profile_id.as_deref(),
        )
    }
}

/// The decision behind [`SessionRow::access`], on the link columns alone.
fn resolve_access(linked_profile_id: Option<&str>, profile_id: Option<&str>) -> SessionAccess {
    match (linked_profile_id, profile_id) {
        (None, _) => SessionAccess::Broken(BrokenLink::VaultLinkGone),
        (Some(_), None) => SessionAccess::Broken(BrokenLink::ProfileGone),
        (Some(_), Some(profile)) => SessionAccess::Profile(profile.to_string()),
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
    /// Where the value comes from: `inline` (stored in `encrypted_value`) or
    /// the id of the source provider whose reference `source_ref` names.
    pub value_source: String,
    /// Present for inline secrets; `None` for ones read from a source.
    pub encrypted_value: Option<String>,
    /// The reference into the vault's source, for a secret read from one.
    /// Read as `COALESCE(source_ref, onepassword_ref)`: older rows carry it
    /// in the second column only.
    pub source_ref: Option<String>,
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
    /// The version of the value now in place (`current_version`), 0 for a
    /// value written before versions. A refusal of an LLM key's sign-in
    /// holds for this value only (`proxy::llm_chain`).
    pub current_version: i32,
    /// Its place in the order of its vault's LLM keys (`vault_llm_key_order`),
    /// lowest first, set by [`place_llm_keys`] for the vault a session uses.
    /// `None` for a key the order does not place, and for every other
    /// secret. Not a column of `secrets`: no query selects it.
    #[sqlx(default)]
    pub llm_position: Option<i32>,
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

/// The organization services shared with one vault, by id, per table. Read
/// once when the vault's credentials load, never per request. Empty unless
/// the build installs a reader (`context::hooks::SharedServices`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SharedServices {
    pub secret_ids: Vec<String>,
    pub app_connection_ids: Vec<String>,
}

/// Never outside the vault: keep the rows in `vault_id`,
/// and the organization-level rows whose id is in `shared` (the services shared
/// with this vault). Another vault's row, and an organization row not
/// shared with the vault, both go, whatever rule named them. The second
/// guard of a vault-only connect, after the fetch.
pub fn within_vault<T: InVault>(rows: &mut Vec<T>, vault_id: &str, shared: &[String]) {
    rows.retain(|row| match row.vault_id() {
        Some(vault) => vault == vault_id,
        None => shared.iter().any(|id| id == row.id()),
    });
}

/// What one agent session may use: the ids its `agent_session_access` rows
/// name. Empty is the fail-closed default: a session with no row uses
/// nothing.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionServices {
    pub secret_ids: std::collections::HashSet<String>,
    pub app_connection_ids: std::collections::HashSet<String>,
}

/// What `session_id` lists, read inside its organization. A row naming
/// another organization's session is not read. A listed secret or connection
/// is only ever an id to keep: the rows themselves come from the vault's own
/// reads, so a bad row can narrow what a session uses and can never widen it.
pub async fn find_session_services(
    pool: &PgPool,
    organization_id: &str,
    session_id: &str,
) -> Result<SessionServices> {
    let rows: Vec<(Option<String>, Option<String>)> = sqlx::query_as(
        r#"SELECT secret_id, app_connection_id
           FROM agent_session_access
           WHERE session_id = $1 AND organization_id = $2"#,
    )
    .bind(session_id)
    .bind(organization_id)
    .fetch_all(pool)
    .await
    .context("querying agent_session_access")?;
    let mut services = SessionServices::default();
    for (secret_id, app_connection_id) in rows {
        services.secret_ids.extend(secret_id);
        services.app_connection_ids.extend(app_connection_id);
    }
    Ok(services)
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
/// by any creator. That is right only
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

/// Verify that a user may access a workspace: the workspace belongs to an
/// organization the user is an active member of. Scopes browser requests
/// signed in through the hosted identity provider to the `X-Workspace-Id`
/// they specify instead of a default workspace.
///
/// This is the liveness gate every edition runs, under whatever role check a
/// build installs on top.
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

/// The session lookup, shared by both ways a session is found, so its fences
/// can never differ between them: not ended, not expired, in its vault's
/// organization, its starter still there, and the profile only through the
/// vault's own link. `$columns` adds what one lookup needs on top, `$filter`
/// is the rest of its `WHERE`.
///
/// The starter is a person, or an identity (the table allows one at most).
/// An identity is joined only when it is not deleted, in the session's own
/// organization, and, when it is a machine, of the session's own vault. The
/// account behind the session is the person's, or the person a device
/// belongs to, read from the identity on every lookup. So none of these is
/// ever found: a session whose identity is deleted, of another
/// organization or of another vault, one whose account is gone, and one
/// with no starter at all. A paused identity is found: whether it may use
/// the vault now is the caller's question (`starter_may_use_vault`).
///
/// Of the two starter lines in the `WHERE`, the second (an account, or a
/// machine) refuses every one of those cases. The first (an
/// identity's session needs its identity joined) guards only a row naming
/// both a person and an identity, which the table's CHECK forbids, so no
/// test can reach it.
macro_rules! session_lookup_sql {
    ($columns:literal, $filter:literal) => {
        concat!(
            "SELECT s.id, s.name, s.vault_id, s.organization_id,
                  apv.access_profile_id AS linked_profile_id,
                  prof.id AS profile_id,
                  s.token_id,
                  (floor(extract(epoch FROM s.expires_at) * 1000))::bigint AS expires_at_ms,
                  (floor(extract(epoch FROM o.unclaimed_until) * 1000))::bigint AS unclaimed_until_ms,
                  u.id AS starter_user_id,
                  i.id AS identity_id,
                  (i.vault_id IS NOT NULL) AS identity_is_machine,
                  (i.disabled_at IS NOT NULL) AS identity_paused",
            $columns,
            " FROM agent_sessions s
           JOIN vaults p ON p.id = s.vault_id AND p.organization_id = s.organization_id
           JOIN organizations o ON o.id = s.organization_id
           LEFT JOIN identities i
                  ON i.id = s.started_by_identity_id
                 AND i.organization_id = s.organization_id
                 AND i.deleted_at IS NULL
                 AND (i.vault_id IS NULL OR i.vault_id = s.vault_id)
           LEFT JOIN users u ON u.id = COALESCE(s.started_by_user_id, i.user_id)
           LEFT JOIN access_profile_vaults apv
                  ON apv.vault_id = s.vault_id
                 AND apv.organization_id = s.organization_id
           LEFT JOIN access_profiles prof
                  ON prof.id = apv.access_profile_id
                 AND prof.organization_id = s.organization_id
           WHERE s.ended_at IS NULL
             AND (s.expires_at IS NULL OR s.expires_at > (now() AT TIME ZONE 'utc'))
             AND (s.started_by_identity_id IS NULL) = (i.id IS NULL)
             AND (u.id IS NOT NULL OR i.vault_id IS NOT NULL)
             AND ",
            $filter,
            " LIMIT 1"
        )
    };
}

/// Look up a live session by its id, inside one organization. An id of
/// another organization's session finds nothing: the organization is in the
/// query, not checked after it. For a caller that already knows both and
/// holds no token of the session's.
pub async fn find_session_by_id_in_organization(
    pool: &PgPool,
    organization_id: &str,
    session_id: &str,
) -> Result<Option<SessionRow>> {
    sqlx::query_as::<_, SessionRow>(session_lookup_sql!(
        "",
        "s.id = $1 AND s.organization_id = $2"
    ))
    .bind(session_id)
    .bind(organization_id)
    .fetch_optional(pool)
    .await
    .context("querying agent session by id in organization")
}

/// Look up a live session by the id inside its `oc_agent_` token. An ended
/// or expired session finds nothing. The secret is NOT checked here: the
/// caller compares `secret_hash`, and then asks whether the starter may
/// still use the vault.
pub async fn find_session_by_token_id(
    pool: &PgPool,
    token_id: &str,
) -> Result<Option<SessionTokenRow>> {
    sqlx::query_as::<_, SessionTokenRow>(session_lookup_sql!(
        ", s.secret_hash,
           (s.last_used_at IS NULL
            OR s.last_used_at < (now() AT TIME ZONE 'utc') - interval '1 minute') AS touch_due",
        "s.token_id = $1"
    ))
    .bind(token_id)
    .fetch_optional(pool)
    .await
    .context("querying agent session by token id")
}

/// The stored hash of the session with this token id, whatever its state,
/// its vault, and whether the session was ended (an ended session never works again,
/// one that ran out can be given more time). Asked only after
/// [`find_session_by_token_id`] found no live session, to tell the holder of
/// a stopped session's token from a guess. It decides nothing: the caller is
/// refused either way.
pub async fn find_any_session_hash_by_token_id(
    pool: &PgPool,
    token_id: &str,
) -> Result<Option<(String, String, bool)>> {
    sqlx::query_as::<_, (String, String, bool)>(
        "SELECT secret_hash, vault_id, (ended_at IS NOT NULL) FROM agent_sessions
         WHERE token_id = $1",
    )
    .bind(token_id)
    .fetch_optional(pool)
    .await
    .context("querying agent session hash by token id")
}

/// Record that a session was just used. Writes at most once a minute per
/// session: the condition is in the statement, so two gateways racing write
/// once. An ended session is left alone. Inside one organization: the fence
/// is in the statement, not in the caller. Returns whether this call wrote.
pub async fn touch_session(pool: &PgPool, organization_id: &str, session_id: &str) -> Result<bool> {
    let done = sqlx::query(
        r#"UPDATE agent_sessions
           SET last_used_at = (now() AT TIME ZONE 'utc')
           WHERE id = $1
             AND organization_id = $2
             AND ended_at IS NULL
             AND (last_used_at IS NULL
                  OR last_used_at < (now() AT TIME ZONE 'utc') - interval '1 minute')"#,
    )
    .bind(session_id)
    .bind(organization_id)
    .execute(pool)
    .await
    .context("recording agent session use")?;
    Ok(done.rows_affected() > 0)
}

/// Store a session token's hash under the current pepper, after it checked
/// out under an earlier one. Pinned to the old hash, so a row changed
/// meanwhile is left alone, and never an ended session's. Inside one
/// organization, as every write of a session is.
pub async fn rehash_session_token(
    pool: &PgPool,
    organization_id: &str,
    session_id: &str,
    old_hash: &str,
    new_hash: &str,
) -> Result<bool> {
    let done = sqlx::query(
        r#"UPDATE agent_sessions SET secret_hash = $3
           WHERE id = $1 AND secret_hash = $2 AND organization_id = $4
             AND ended_at IS NULL"#,
    )
    .bind(session_id)
    .bind(old_hash)
    .bind(new_hash)
    .bind(organization_id)
    .execute(pool)
    .await
    .context("rehashing agent session token")?;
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

/// Whether vault `vault_id` exists in organization `organization_id`. Both
/// ids are in the query's own `WHERE`, so a vault of another organization
/// reads as no vault.
pub async fn vault_in_organization(
    pool: &PgPool,
    organization_id: &str,
    vault_id: &str,
) -> Result<bool> {
    let row: Option<(i32,)> =
        sqlx::query_as(r#"SELECT 1 FROM vaults WHERE id = $1 AND organization_id = $2"#)
            .bind(vault_id)
            .bind(organization_id)
            .fetch_optional(pool)
            .await
            .context("querying a vault in its organization")?;
    Ok(row.is_some())
}

/// Find all secrets for a given workspace.
pub async fn find_secrets_by_workspace(
    pool: &PgPool,
    workspace_id: &str,
) -> Result<Vec<SecretRow>> {
    sqlx::query_as::<_, SecretRow>(
        r#"SELECT id, name, scope, type, value_source, encrypted_value, COALESCE(source_ref, onepassword_ref) AS source_ref, host_pattern, path_pattern, injection_config, metadata, vault_id, allow_plain_http, current_version FROM secrets WHERE vault_id = $1 AND enabled AND deleted_at IS NULL"#,
    )
    .bind(workspace_id)
    .fetch_all(pool)
    .await
    .context("querying secrets by vault_id")
}

/// The organization-level secrets of `organization_id` among `ids`: the
/// services shared with a vault. An id of another organization, or of a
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
        r#"SELECT id, name, scope, type, value_source, encrypted_value, COALESCE(source_ref, onepassword_ref) AS source_ref, host_pattern, path_pattern, injection_config, metadata, vault_id, allow_plain_http, current_version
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

/// The value versions ([`SecretRow::current_version`]) of `organization_id`'s
/// secrets among `ids`, by id: one read, fenced by the organization in its
/// own `WHERE` (a shared secret's own column, a vault's secret through its
/// vault). An id of another organization, or of a removed secret, finds
/// nothing.
pub async fn secret_versions(
    pool: &PgPool,
    organization_id: &str,
    ids: &[String],
) -> Result<std::collections::HashMap<String, i32>> {
    if ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    let rows: Vec<(String, i32)> = sqlx::query_as(
        r#"SELECT s.id, s.current_version FROM secrets s
           LEFT JOIN vaults v ON v.id = s.vault_id
           WHERE s.id = ANY($2) AND s.deleted_at IS NULL
             AND (v.organization_id = $1
                  OR (s.vault_id IS NULL AND s.organization_id = $1))"#,
    )
    .bind(organization_id)
    .bind(ids)
    .fetch_all(pool)
    .await
    .context("querying secret versions by id")?;
    Ok(rows.into_iter().collect())
}

/// Set each secret's [`SecretRow::llm_position`] from `vault_id`'s order of
/// its LLM keys: one indexed read, fenced by `organization_id` in its own
/// `WHERE`. A secret the order does not place keeps `None`. Called on the
/// rows a session reads for its vault, after [`within_vault`], so another
/// vault's order never applies.
pub async fn place_llm_keys(
    pool: &PgPool,
    organization_id: &str,
    vault_id: &str,
    secrets: &mut [SecretRow],
) -> Result<()> {
    if secrets.is_empty() {
        return Ok(());
    }
    let places: std::collections::HashMap<String, i32> = sqlx::query_as::<_, (String, i32)>(
        r#"SELECT secret_id, position FROM vault_llm_key_order
           WHERE organization_id = $1 AND vault_id = $2"#,
    )
    .bind(organization_id)
    .bind(vault_id)
    .fetch_all(pool)
    .await
    .context("querying the vault's LLM key order")?
    .into_iter()
    .collect();
    for secret in secrets.iter_mut() {
        secret.llm_position = places.get(&secret.id).copied();
    }
    Ok(())
}

/// Update a secret's encrypted value (used for token refresh). The value
/// now set is a rotation: `rotated_at` moves, and one audit row is written
/// in the same statement, with actor kind `system`, system actor `gateway`
/// and no person (see [`replace_app_connection_credentials`]).
pub async fn update_secret_value(
    pool: &PgPool,
    secret_id: &str,
    encrypted_value: &str,
) -> Result<()> {
    sqlx::query(
        r#"WITH updated AS (
             UPDATE secrets s SET encrypted_value = $1, rotated_at = now(), updated_at = now()
             WHERE s.id = $2 AND s.deleted_at IS NULL
             RETURNING s.id, s.scope, s.vault_id,
                       COALESCE(s.organization_id,
                                (SELECT w.organization_id FROM vaults w WHERE w.id = s.vault_id)) AS org_id
           )
           INSERT INTO audit_logs
             (id, vault_id, organization_id, user_id, user_email, action, resource, status,
              source, metadata, actor_kind, system_actor, created_at)
           SELECT gen_random_uuid()::text,
                  CASE WHEN u.scope = 'workspace' THEN u.vault_id ELSE NULL END,
                  u.org_id, NULL, NULL, 'rotate', 'secret', 'success',
                  'app', jsonb_build_object('serviceId', u.id), 'system', 'gateway', now()
           FROM updated u"#,
    )
    .bind(encrypted_value)
    .bind(secret_id)
    .execute(pool)
    .await
    .context("updating secret encrypted value")?;
    Ok(())
}

/// Record that an agent session took back a call of its own that waited
/// for a person: one audit row, with actor kind `system`, system actor
/// `agent-session` and no person, as the row of a session that ends
/// itself. Ids only: never the call.
///
/// Written for a session that is in that vault of that organization and
/// for no other, and an error when no row was written: whoever cancels the
/// call does it only after this (`proxy::kept::cancel`).
pub async fn record_kept_call_cancelled(
    pool: &PgPool,
    organization_id: &str,
    workspace_id: &str,
    session_id: &str,
    approval_id: &str,
) -> Result<()> {
    let written = sqlx::query(
        r#"INSERT INTO audit_logs
             (id, vault_id, organization_id, user_id, user_email, action, resource, status,
              source, metadata, actor_kind, system_actor, created_at)
           SELECT gen_random_uuid()::text, s.vault_id, s.organization_id, NULL, NULL,
                  'update', 'agent-session', 'success', 'api',
                  jsonb_build_object('sessionId', s.id, 'vaultId', s.vault_id,
                                     'by', 'session', 'cancelledApprovalId', $4::text),
                  'system', 'agent-session', now()
           FROM agent_sessions s
           WHERE s.id = $3 AND s.vault_id = $2 AND s.organization_id = $1"#,
    )
    .bind(organization_id)
    .bind(workspace_id)
    .bind(session_id)
    .bind(approval_id)
    .execute(pool)
    .await
    .context("recording the cancel of a kept call")?
    .rows_affected();
    anyhow::ensure!(written == 1, "no such agent session in this vault");
    Ok(())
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
/// engine decodes it to the matching `Identity` variant. A session matches
/// through its vault's profile. The person and group kinds are resolved only
/// by a build whose identity hook does (others decode them fail-closed).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyIdentityRow {
    pub user_id: Option<String>,
    pub group_id: Option<String>,
    /// A vault's access profile: matches the agent sessions of that vault.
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
    /// kind=app: "organization" | "workspace" → inject ALL the session's
    /// connections of `app_provider` at that level; NULL = the app-permission
    /// block/allow rule (no injection).
    pub app_connection_scope: Option<String>,
    pub app_connection_id: Option<String>,
    pub secret_id: Option<String>,
    /// kind=secret: "organization" | "workspace" → inject ALL the session's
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
/// The `source` of a rule that only selects a credential to inject.
///
/// Nothing writes one any more, and a database from before 3.0 may still
/// hold them, on a vault's profile. Such a row still selects its credential
/// for the sessions of that vault, so it is read at connect, and it is never
/// a block or allow decision.
const INJECTION_ONLY_SOURCE: &str = "equipment";

impl PolicyRuleV2Row {
    /// Whether this rule only selects a credential to inject
    /// ([`INJECTION_ONLY_SOURCE`]). The block and allow engine must not see
    /// such a rule: its secret target would permit the secret's host.
    #[must_use]
    pub fn is_injection_only(&self) -> bool {
        self.source == INJECTION_ONLY_SOURCE
    }
}

#[derive(Debug, Clone, PartialEq, FromRow, serde::Serialize, serde::Deserialize)]
pub struct PolicyRuleV2Row {
    pub id: String,
    /// Generation-stable identity — the rate counter keys on it (survives republishes).
    pub logical_id: String,
    pub name: String,
    /// Rule origin (permission | custom | app_permission | blocklist |
    /// default | equipment). See [`Self::is_injection_only`] for `equipment`.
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

/// The people and groups a session's rules may name, resolved by the private
/// loaders at connection resolution. Always empty in the public build. Part
/// of the shared `ConnectResponse` so both builds serialize the same struct.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PrincipalSet {
    /// Human users the session's workspace grants, directly or as
    /// members of a granted group.
    pub user_ids: Vec<String>,
    /// Groups to match: those granted to the workspace directly, plus
    /// every group the inherited users belong to (org-fenced).
    pub group_ids: Vec<String>,
}

/// The published new-model rules for a connection's org + workspace scopes, loaded
/// during connection resolution (cached with `ConnectResponse`). Empty when the
/// engine is off or a load errored, and then no rule allows anything. Shared
/// so `ConnectResponse` can carry it. Only cloud ever populates it.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PolicyV2Rules {
    pub org: Vec<PolicyRuleV2Row>,
    pub workspace: Vec<PolicyRuleV2Row>,
    /// The connection's resolved principal set. Empty unless some
    /// loaded rule targets a user/group identity (lazy). Only cloud ever
    /// populates it.
    #[serde(default)]
    pub principals: PrincipalSet,
    /// The connecting session's vault profile, when it resolves
    /// through one. A rule naming this profile applies to the session.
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

/// The specific credentials the connect's published v2 rules ALLOW a
/// session of the vault to have injected, derived ONCE at connect-resolution
/// from the already-loaded `PolicyV2Rules` (pure, DB-free). The rules know no
/// session, so this selects nothing on its own: [`RulePicks::in_session`]
/// turns it into the [`InjectSelection`] every resolver reads.
#[derive(Debug, Clone, Default)]
pub struct RulePicks {
    /// Specific `Secret` ids named by the session's matching `kind=secret` allow
    /// targets.
    pub secret_ids: std::collections::HashSet<String>,
    /// Specific `AppConnection` id → its access limit (the matching rule's
    /// conditions) for `kind=connection` allow targets.
    pub connections: std::collections::HashMap<String, Option<serde_json::Value>>,
    /// (provider, level) pairs from `kind=app` allow targets carrying a
    /// `connection_scope`: inject ALL the session's connections of `provider` at
    /// that org/workspace `level`. The rule itself carries no per-connection
    /// access limit, but the connections it resolves to are still bounded by
    /// `boundaries` below, applied where those ids are read from the database.
    pub app_scopes: Vec<(String, String)>,
    /// Connection id → the ORG's resource boundary for it, when the
    /// organization restricts how far that credential may reach. Kept separate
    /// from `connections` because a boundary is not an allow rule: it applies to
    /// whatever the session ends up with, including a connection pulled in by an
    /// `app_scopes` (provider-level) rule, which is resolved from the database
    /// long after the rules are folded. Always empty in OSS.
    pub boundaries: std::collections::HashMap<String, serde_json::Value>,
    /// Levels ("organization" | "workspace") from `kind=secret` allow targets
    /// carrying a `secret_scope`: inject ALL the session's secrets at that level
    /// (a level selection, no per-secret guard).
    pub secret_scopes: Vec<String>,
}

impl RulePicks {
    /// Narrowing: keep only what the session lists. The selection is then
    /// `what the rules pick ∩ what the session lists`, for every kind of
    /// service: a key, an LLM key, an app connection, and an organization's
    /// service shared with the vault. A level pick ("every key at this
    /// level") still picks by level, and is cut to the listed ids like any
    /// other, so it can never give a service the session does not list.
    #[must_use]
    pub fn in_session(self, session: SessionServices) -> InjectSelection {
        InjectSelection {
            picks: self,
            session,
        }
    }
}

/// What one session may have injected: the rules' picks narrowed to what the
/// session lists. Made only by [`RulePicks::in_session`], and read only
/// through methods that apply both halves, so no caller can read the rules'
/// picks without the session's list. NOT cached on its own: it feeds the
/// resolvers whose output (`injection_rules` / `app_connections`) is what
/// rides `ConnectResponse`.
#[derive(Debug, Clone, Default)]
pub struct InjectSelection {
    picks: RulePicks,
    session: SessionServices,
}

impl InjectSelection {
    /// What the agent session lists.
    #[must_use]
    pub fn session(&self) -> &SessionServices {
        &self.session
    }

    /// Whether the rules pick any secret at all, by id or by level. When
    /// not, no secret is read for the session.
    #[must_use]
    pub fn picks_secrets(&self) -> bool {
        !self.picks.secret_ids.is_empty() || !self.picks.secret_scopes.is_empty()
    }

    /// Whether the rules pick any app connection at all, by id or by
    /// provider and level. When not, no connection is read for the session.
    #[must_use]
    pub fn picks_connections(&self) -> bool {
        !self.picks.connections.is_empty() || !self.picks.app_scopes.is_empty()
    }

    /// The access limit of the rule that names this connection, if any.
    #[must_use]
    pub fn access_limit(&self, connection_id: &str) -> Option<&serde_json::Value> {
        self.picks
            .connections
            .get(connection_id)
            .and_then(Option::as_ref)
    }

    /// The organization's resource boundary for this connection, if any.
    #[must_use]
    pub fn boundary(&self, connection_id: &str) -> Option<&serde_json::Value> {
        self.picks.boundaries.get(connection_id)
    }

    /// Whether this secret is selected: the rules pick it, by its id
    /// (`kind=secret`) or as one of ALL secrets at its `scope`, AND the
    /// session lists it.
    #[must_use]
    pub fn selects_secret(&self, id: &str, scope: &str) -> bool {
        self.session.secret_ids.contains(id)
            && (self.picks.secret_ids.contains(id)
                || self.picks.secret_scopes.iter().any(|s| s == scope))
    }

    /// Whether this connection is selected: the rules pick it, by its id
    /// (`kind=connection`) or as one of ALL connections of `provider` at
    /// `scope` (`kind=app` + `connection_scope`), AND the session lists it.
    #[must_use]
    pub fn selects_connection(&self, id: &str, provider: &str, scope: &str) -> bool {
        self.session.app_connection_ids.contains(id)
            && (self.picks.connections.contains_key(id)
                || self
                    .picks
                    .app_scopes
                    .iter()
                    .any(|(p, s)| p == provider && s == scope))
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
/// (both vault rows, same vault, same organization). For a session on its
/// vault's profile a key borrowed from another vault, or from an
/// organization-level source, is a credential from outside the vault, so it
/// is not lent and the connection reads as unavailable. A feature that later
/// shares one vault's installation with another must give the borrowing
/// connection its own copy, or change this fence on purpose. Returns the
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
          WHERE c.id = $3 AND c.credentials = $4 AND c.scope = $5 AND c.deleted_at IS NULL
            AND m.organization_id = $6 AND m.user_id = $1 AND m.status <> 'suspended'
            AND c.provider = 'postgres' AND c.status = 'connected'
            AND (($2::text IS NOT NULL AND c.scope = 'workspace' AND c.vault_id = $2
                  AND (c.organization_id IS NULL OR c.organization_id = $6)
                  AND EXISTS (SELECT 1 FROM vaults w WHERE w.id = $2 AND w.organization_id = $6))
              OR ($2::text IS NULL AND c.scope = 'organization' AND c.organization_id = $6 AND c.vault_id IS NULL))
            AND (c.metadata->'superuser') IS DISTINCT FROM to_jsonb($7::boolean)
          RETURNING c.id, c.scope
        ) INSERT INTO audit_logs
          (id, vault_id, organization_id, user_id, user_email, action, resource, status, source, metadata, created_at)
          SELECT gen_random_uuid()::text, CASE WHEN updated.scope = 'workspace' THEN $2 ELSE NULL END,
                 $6, $1, u.email, 'update', 'app-connection', 'success', 'api',
                 jsonb_build_object('serviceId', updated.id, 'superuser', $7::boolean), now()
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

/// Whether `workspace_id` has a connected remote MCP server on `hostname`:
/// its plain `metadata` names the server's URL (`https://host/path`, as the
/// API stores it: lower case, no port). It only says whether the vault's
/// connections are worth reading for a host no provider has. Which
/// connection serves a request, and where a token goes, is decided after,
/// from the sealed credential. No credential is read here.
pub async fn vault_has_mcp_server_on_host(
    pool: &PgPool,
    workspace_id: &str,
    hostname: &str,
) -> Result<bool> {
    let origin = format!("https://{}", hostname.to_ascii_lowercase());
    sqlx::query_scalar::<_, bool>(
        r#"SELECT EXISTS (
             SELECT 1 FROM app_connections c
             WHERE c.vault_id = $1 AND c.provider = 'remote-mcp'
               AND c.status = 'connected' AND c.enabled AND c.deleted_at IS NULL
               AND (lower(c.metadata->>'mcp_server_url') = $2
                    OR starts_with(lower(c.metadata->>'mcp_server_url'), $2 || '/')))"#,
    )
    .bind(workspace_id)
    .bind(origin)
    .fetch_one(pool)
    .await
    .context("querying remote MCP servers by host")
}

/// The connected organization-level app connections of `organization_id`
/// among `ids`: the services shared with a vault. An id of another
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
/// vault and its organization in the query. What a session on its vault's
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
/// (`rotate`) is written in the same statement, with actor kind `system`
/// and system actor `gateway`. A system row names no person: its user
/// columns are NULL, so the row is written whoever is, or is not, in the
/// organization.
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
             WHERE c.id = $2 AND c.credentials = $3 AND c.deleted_at IS NULL
             RETURNING c.id, c.scope, c.vault_id,
                       COALESCE(c.organization_id,
                                (SELECT w.organization_id FROM vaults w WHERE w.id = c.vault_id)) AS org_id
           )
           INSERT INTO audit_logs
               (id, vault_id, organization_id, user_id, user_email, action, resource, status,
                source, metadata, actor_kind, system_actor, created_at)
             SELECT gen_random_uuid()::text,
                    CASE WHEN u.scope = 'workspace' THEN u.vault_id ELSE NULL END,
                    u.org_id, NULL, NULL, 'rotate', 'app-connection', 'success',
                    'app', jsonb_build_object('serviceId', u.id), 'system', 'gateway', now()
             FROM updated u"#,
    )
    .bind(encrypted_credentials)
    .bind(connection_id)
    .bind(expected)
    .execute(executor)
    .await
    .context("replacing app_connection credentials")?;
    // One audit row per credential written: the insert reads the update.
    Ok(result.rows_affected() == 1)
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
              AND c.status = 'connected' AND c.deleted_at IS NULL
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
/// account, on the same lists and rules); any reconnect clears the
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
           WHERE id = $1 AND credentials = $2 AND deleted_at IS NULL"#,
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
           WHERE id = $1 AND status = 'connected' AND deleted_at IS NULL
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
           WHERE id = $1 AND deleted_at IS NULL
             AND metadata -> 'githubOrgAccess' -> $2::text = $3::jsonb"#,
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

/// [`find_external_source_generation`], with the row locked `FOR SHARE`
/// until the transaction `conn` is in ends. A disconnect (which deletes the
/// row) and a new connection (which writes it again) wait for that, and so
/// does the flush that follows either, so what the transaction caches
/// meanwhile is flushed after them. A shared lock does not change the
/// row's `xmin`, so its generation reads the same.
pub async fn lock_external_source_generation(
    conn: &mut sqlx::PgConnection,
    workspace_id: &str,
    provider: &str,
) -> Result<Option<ExternalSourceGeneration>> {
    sqlx::query_scalar::<_, ExternalSourceGeneration>(
        r#"SELECT xmin::text::bigint FROM external_sources
           WHERE vault_id = $1 AND provider = $2 LIMIT 1
           FOR SHARE"#,
    )
    .bind(workspace_id)
    .bind(provider)
    .fetch_optional(&mut *conn)
    .await
    .context("locking external_sources generation")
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

/// Update only the connection_data JSON of a vault connection, when the row
/// is still at `expected`. Returns the row's new generation, or `None` when
/// the row was replaced (a newer pairing) or removed (a disconnect), so a
/// late write of an old session never overwrites a newer one.
pub async fn update_external_source_data(
    pool: &PgPool,
    workspace_id: &str,
    provider: &str,
    connection_data: &serde_json::Value,
    expected: ExternalSourceGeneration,
) -> Result<Option<ExternalSourceGeneration>> {
    sqlx::query_scalar::<_, ExternalSourceGeneration>(
        r#"UPDATE external_sources SET connection_data = $3, updated_at = NOW()
           WHERE vault_id = $1 AND provider = $2 AND xmin::text::bigint = $4
           RETURNING xmin::text::bigint"#,
    )
    .bind(workspace_id)
    .bind(provider)
    .bind(connection_data)
    .bind(expected)
    .fetch_optional(pool)
    .await
    .context("updating external_sources connection_data")
}

/// Delete a vault connection for a workspace + provider pair. Answers whether
/// there was one.
pub async fn delete_external_source(
    pool: &PgPool,
    workspace_id: &str,
    provider: &str,
) -> Result<bool> {
    let deleted =
        sqlx::query(r#"DELETE FROM external_sources WHERE vault_id = $1 AND provider = $2"#)
            .bind(workspace_id)
            .bind(provider)
            .execute(pool)
            .await
            .context("deleting external_sources")?;
    Ok(deleted.rows_affected() > 0)
}

#[cfg(test)]
mod session_access_tests {
    use super::{resolve_access, BrokenLink, SessionAccess, Starter};

    #[test]
    fn a_vault_with_its_profile_resolves() {
        assert_eq!(
            resolve_access(Some("p1"), Some("p1")),
            SessionAccess::Profile("p1".into())
        );
    }

    /// Every broken link fails closed. A profile in another organization
    /// reaches here as a missing profile: the query's joins are fenced by
    /// the session's organization.
    #[test]
    fn every_broken_link_fails_closed() {
        for (row, want) in [
            (resolve_access(None, None), BrokenLink::VaultLinkGone),
            (resolve_access(None, Some("p1")), BrokenLink::VaultLinkGone),
            (resolve_access(Some("p1"), None), BrokenLink::ProfileGone),
        ] {
            assert_eq!(row, SessionAccess::Broken(want));
        }
    }

    fn some(value: &str) -> Option<String> {
        Some(value.to_string())
    }

    /// Each starter the lookup can find, from its four columns.
    #[test]
    fn a_starter_is_read_from_the_columns_that_name_it() {
        assert_eq!(
            Starter::from_columns(some("u1"), None, false, false),
            Some(Starter::Person {
                user_id: "u1".to_string()
            })
        );
        for paused in [false, true] {
            assert_eq!(
                Starter::from_columns(None, some("i1"), true, paused),
                Some(Starter::Machine {
                    identity_id: "i1".to_string(),
                    paused
                })
            );
            assert_eq!(
                Starter::from_columns(some("u1"), some("i1"), false, paused),
                Some(Starter::Device {
                    identity_id: "i1".to_string(),
                    user_id: "u1".to_string(),
                    paused
                })
            );
        }
    }

    /// Columns the lookup's `WHERE` cannot produce name no starter, and the
    /// read fails: never a session with a default starter. A kind is never
    /// guessed from a missing column: a device whose account is not joined
    /// is no machine, and a machine with an account is no device.
    #[test]
    fn columns_that_name_no_starter_fail_closed() {
        for (user_id, is_machine, paused) in [
            (None, false, false),
            (None, false, true),
            (None, true, false),
            (some("u1"), false, true),
            (some("u1"), true, false),
        ] {
            assert_eq!(
                Starter::from_columns(user_id, None, is_machine, paused),
                None
            );
        }
        for paused in [false, true] {
            // A device with no account behind it.
            assert_eq!(Starter::from_columns(None, some("i1"), false, paused), None);
            // A machine with an account behind it.
            assert_eq!(
                Starter::from_columns(some("u1"), some("i1"), true, paused),
                None
            );
        }
    }

    /// The log's word for each starter and the id of its identity, and the
    /// starter a test's row gets: a person with no id, who is nobody's
    /// member.
    #[test]
    fn a_starter_names_its_kind_for_the_log() {
        assert_eq!(
            Starter::default(),
            Starter::Person {
                user_id: String::new()
            },
            "the default starter reaches nothing"
        );
        assert_eq!(Starter::default().kind(), "person");
        assert_eq!(Starter::default().identity_id(), None);
        for user_id in [None, some("u1")] {
            assert_eq!(
                Starter::from_columns(user_id.clone(), some("i1"), user_id.is_none(), false)
                    .as_ref()
                    .and_then(Starter::identity_id),
                Some("i1")
            );
        }
        assert_eq!(
            Starter::from_columns(None, some("i1"), true, false).map(|s| s.kind()),
            Some("machine")
        );
        assert_eq!(
            Starter::from_columns(some("u1"), some("i1"), false, false).map(|s| s.kind()),
            Some("device")
        );
    }
}

/// Narrowing: the selection is what the rules pick AND what the session
/// lists, for each kind of service.
#[cfg(test)]
mod in_session_tests {
    use super::{RulePicks, SessionServices};

    /// Rules that pick everything a vault could hold: two keys by id, every
    /// key at both levels, a connection by id and every `gmail` connection
    /// at both levels.
    fn rules_pick_everything() -> RulePicks {
        let mut selection = RulePicks::default();
        selection
            .secret_ids
            .extend(["sec_key".to_string(), "sec_llm".to_string()]);
        selection.secret_scopes = vec!["workspace".into(), "organization".into()];
        selection.connections.insert("conn_app".to_string(), None);
        selection.app_scopes = vec![
            ("gmail".into(), "workspace".into()),
            ("gmail".into(), "organization".into()),
        ];
        selection
    }

    fn lists(secrets: &[&str], connections: &[&str]) -> SessionServices {
        SessionServices {
            secret_ids: secrets.iter().map(|s| (*s).to_string()).collect(),
            app_connection_ids: connections.iter().map(|s| (*s).to_string()).collect(),
        }
    }

    /// An empty list selects nothing, whatever the rules pick. Removing the
    /// session test from `selects_*` fails here.
    #[test]
    fn no_list_selects_nothing() {
        let selection = rules_pick_everything().in_session(SessionServices::default());
        assert!(!selection.selects_secret("sec_key", "workspace"));
        assert!(!selection.selects_secret("sec_shared", "organization"));
        assert!(!selection.selects_connection("conn_app", "gmail", "workspace"));
        assert!(!selection.selects_connection("conn_shared", "gmail", "organization"));
    }

    /// A key (a `generic` secret): selected only when listed.
    #[test]
    fn a_key_is_selected_only_when_the_session_lists_it() {
        let selection = rules_pick_everything().in_session(lists(&["sec_key"], &[]));
        assert!(selection.selects_secret("sec_key", "workspace"));
        assert!(!selection.selects_secret("sec_other", "workspace"));
    }

    /// An LLM key is a secret row like any other: the same list decides.
    #[test]
    fn an_llm_key_is_selected_only_when_the_session_lists_it() {
        let listed = rules_pick_everything().in_session(lists(&["sec_llm"], &[]));
        assert!(listed.selects_secret("sec_llm", "workspace"));
        let unlisted = rules_pick_everything().in_session(lists(&["sec_key"], &[]));
        assert!(!unlisted.selects_secret("sec_llm", "workspace"));
    }

    /// An app connection: by its id or by its app and level, and only when
    /// listed.
    #[test]
    fn an_app_connection_is_selected_only_when_the_session_lists_it() {
        let selection = rules_pick_everything().in_session(lists(&[], &["conn_app", "conn_gmail"]));
        assert!(selection.selects_connection("conn_app", "slack", "workspace"));
        assert!(selection.selects_connection("conn_gmail", "gmail", "workspace"));
        assert!(!selection.selects_connection("conn_gmail_2", "gmail", "workspace"));
    }

    /// An organization's service shared with the vault is listed by its own
    /// id, like any other, and the level pick alone never selects it.
    #[test]
    fn a_shared_service_is_selected_only_when_the_session_lists_it() {
        let selection =
            rules_pick_everything().in_session(lists(&["sec_shared"], &["conn_shared"]));
        assert!(selection.selects_secret("sec_shared", "organization"));
        assert!(!selection.selects_secret("sec_shared_2", "organization"));
        assert!(selection.selects_connection("conn_shared", "gmail", "organization"));
        assert!(!selection.selects_connection("conn_shared_2", "gmail", "organization"));
    }

    /// The list only narrows: a service the rules do not pick stays out,
    /// listed or not.
    #[test]
    fn a_listed_service_the_rules_do_not_pick_is_not_selected() {
        let selection = RulePicks::default().in_session(lists(&["sec_key"], &["conn_app"]));
        assert!(!selection.selects_secret("sec_key", "workspace"));
        assert!(!selection.selects_connection("conn_app", "gmail", "workspace"));
    }

    /// A list is of ids of one kind: a secret's id listed as a connection
    /// (or the reverse) selects nothing.
    #[test]
    fn the_two_lists_never_cross() {
        let selection = rules_pick_everything().in_session(lists(&["conn_app"], &["sec_key"]));
        assert!(!selection.selects_secret("sec_key", "workspace"));
        assert!(!selection.selects_connection("conn_app", "gmail", "workspace"));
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

//! Policy resolution and caching for CONNECT decisions.
//!
//! Resolves what to do when the gateway receives a CONNECT request by querying
//! the database directly via SQLx. Responses are cached per (agent, host)
//! with a configurable TTL.
//!
//! Cache keys hold ids only, never a token: a key can reach a log line or a
//! `SCAN` listing where a value never does. Each cached type's namespace
//! carries a version (`connect:v10:`), raised when the type's shape changes, so
//! a deploy reads the old entries as a clean miss instead of failing to parse
//! each one.

mod cached_rules;
pub mod check;
pub mod flush_signal;
pub mod sealed;

use std::borrow::Cow;
#[cfg(test)]
use std::sync::Arc;

use tracing::{debug, info, warn};

use cache::CacheStore;
use context::credentials::{self, Family, PepperMatch};
use crypto::owners;
use inject::secret_inject;
use inject::{Injection, InjectionRule, Secret};

/// How long to cache resolved connect responses before re-checking.
const CACHE_TTL_SECS: u64 = 60;

/// The version in the connect cache's namespace. Raise it when
/// [`CachedConnect`] changes shape. v1 was the unversioned `connect:` that
/// held the agent's token in the key, v2 held plain injection rules, v3
/// holds them sealed, v4 carries the agent's vault profile, v5
/// holds a vault-only agent's connections marked `vault_only` and never an
/// organization row, v6 adds each rule's item ref, v7 adds
/// each rule's and app connection's `allow_plain_http`.
/// v8 says what each entry is bound to: an old token's digest, or an agent
/// credential's id and expiry. v9: a vault-only entry may hold organization
/// rows shared with the vault, so no v8 entry is read as that answer.
/// v10 renames each app connection's limit field to `access_limit`; a v9
/// entry would read its limit as absent, so none is read here.
const CONNECT_CACHE_VERSION: &str = "v10";

/// The version in the app injection cache's namespace. Raise it when
/// `CachedAppInjection` changes shape. v3 holds the rules sealed, v4 adds
/// each rule's item ref (so a v3 entry, without it, is never read), v5 adds
/// each rule's `allow_plain_http`.
const INJECTION_CACHE_VERSION: &str = "v5";

/// Every cached connect response of one workspace starts with this prefix.
/// The responses carry credential ciphertext, so anything that replaces a
/// credential drops the prefix (the server's cache flush, a refused token).
#[must_use]
pub fn connect_cache_prefix(organization_id: &str, workspace_id: &str) -> String {
    format!("connect:{CONNECT_CACHE_VERSION}:{organization_id}:{workspace_id}:")
}

/// The cache key of one agent's connect response for one host. `subject` is
/// [`connect_cache_subject`]: its credential's id. Never a token.
#[must_use]
pub fn connect_cache_key(
    organization_id: &str,
    workspace_id: &str,
    subject: &str,
    hostname: &str,
) -> String {
    format!(
        "{}{subject}:{hostname}",
        connect_cache_prefix(organization_id, workspace_id)
    )
}

/// Who a connect cache entry is for: the `oc_agent_` credential's id, so a
/// replaced credential never reads its predecessor's entry. `None` for any
/// token that is not exactly an agent credential: nothing is cached or read
/// for it.
#[must_use]
pub fn connect_cache_subject(token: &str) -> Option<String> {
    credentials::agent_token_id(token).map(credentials::credential_cache_segment)
}

/// Every cached injection-rule entry of one workspace starts with this
/// prefix; [`connection_injection_cache_prefix`] narrows it to a connection.
#[must_use]
pub fn injection_cache_prefix(organization_id: &str, workspace_id: &str) -> String {
    format!("app_injection:{INJECTION_CACHE_VERSION}:{organization_id}:{workspace_id}:")
}

/// Every cached injection-rule entry of one connection (any host, any session
/// policy) starts with this prefix. The trailing `:` keeps connection `c1`
/// from matching `c10`.
#[must_use]
pub fn connection_injection_cache_prefix(
    organization_id: &str,
    workspace_id: &str,
    connection_id: &str,
) -> String {
    format!(
        "{}{connection_id}:",
        injection_cache_prefix(organization_id, workspace_id)
    )
}

/// The injection-rule cache key of `conn` on `hostname`.
///
/// A connection selected for a vault-only connect (an agent on its vault's
/// profile) gets a `:pool=vault` marker right after the host, BEFORE the
/// session-policy suffix: a host never holds `:`, and the policy suffix is
/// always `:{json}` whose first byte is `{` or another JSON value, never
/// `p`, so no policy can produce the marker and no two keys collide. Its
/// mint may differ from a no-row agent's (the borrowed GitHub App key is
/// fenced to the vault), so the two never share an entry. The prefix is
/// unchanged, so the per-connection and per-vault flushes cover both, and
/// a no-row agent's key is byte for byte what it was (no version raise).
fn injection_cache_key(
    organization_id: &str,
    workspace_id: &str,
    conn: &db::AppConnectionRow,
    hostname: &str,
) -> String {
    let pool_marker = if conn.vault_only { ":pool=vault" } else { "" };
    let policy_suffix = conn
        .access_limit
        .as_ref()
        .map(|sp| format!(":{sp}"))
        .unwrap_or_default();
    format!(
        "{}{hostname}{pool_marker}{policy_suffix}",
        connection_injection_cache_prefix(organization_id, workspace_id, &conn.id)
    )
}

/// Header name for per-request app connection disambiguation (request).
pub const CONNECTION_ID_HEADER: &str = "x-onecli-connection-id";
/// Header name for listing available connections (response).
pub const CONNECTIONS_HEADER: &str = "x-onecli-connections";

/// Response header the gateway adds (to the agent, never upstream) when a
/// granted secret for the host could not be produced and the request went
/// out without it. Its one value names no secret, id or reason.
pub const CREDENTIAL_HEADER: &str = "x-onecli-credential";

/// Mark a response the agent receives with [`CREDENTIAL_HEADER`] when
/// `skipped` (`ResolvedRules::credential_skipped`): the upstream's 401 then
/// says why.
pub fn mark_credential_unavailable<B>(resp: &mut hyper::Response<B>, skipped: bool) {
    if skipped {
        resp.headers_mut().insert(
            CREDENTIAL_HEADER,
            hyper::header::HeaderValue::from_static("unavailable"),
        );
    }
}

/// Which ORG/WORKSPACE credential pool a connecting agent draws from. The v2
/// selection IS the whole story: every agent is rule-selected (the legacy
/// `agents.secret_mode` column is dropped).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InjectionPool {
    /// A rule-driven selection: the fenced pool narrowed to what the agent's
    /// v2 allow rules name.
    RuleSelected,
    /// No selection: nothing from the org/workspace pool is injected. The old
    /// per-agent grant tables are unread and there is no all-mode fallback.
    /// An empty selection injects NOTHING, or a deliberately restricted agent
    /// would silently receive every org/workspace credential.
    Empty,
}

/// The pool for the SECRET side: rule-selected when the agent's rules name
/// secret ids and/or whole levels.
pub fn secret_pool(selection: &db::InjectSelection) -> InjectionPool {
    if selection.secret_ids.is_empty() && selection.secret_scopes.is_empty() {
        return InjectionPool::Empty;
    }
    InjectionPool::RuleSelected
}

/// The pool for the APP-CONNECTION side: the symmetric rule, over named
/// connection ids and/or (provider, level) scopes.
pub fn connection_pool(selection: &db::InjectSelection) -> InjectionPool {
    if selection.connections.is_empty() && selection.app_scopes.is_empty() {
        return InjectionPool::Empty;
    }
    InjectionPool::RuleSelected
}

/// The organization items shared with the agent's vault, from the build's
/// `SharedItems` hook. Read while the connect resolves, so a cached answer
/// carries them and a request never reads them. An error fails the connect
/// closed, with the vault's id in the log and nothing else.
async fn shared_with_vault(
    pool: &sqlx::PgPool,
    agent: &db::AgentRow,
) -> Result<db::SharedItems, ConnectError> {
    context::hooks::shared_items()
        .load(pool, &agent.organization_id, &agent.workspace_id)
        .await
        .map_err(|e| {
            tracing::warn!(vault_id = %agent.workspace_id, "shared items could not be read");
            db_err(e)
        })
}

/// The tier label for `agent`'s organization. Requests and checks both ask
/// here, so they pass the meter the same label.
pub(crate) async fn usage_tier(
    meter: &dyn context::hooks::UsageMeter,
    agent: &db::AgentRow,
) -> String {
    meter.usage_tier(&agent.organization_id).await
}

// ── Data types ──────────────────────────────────────────────────────────

/// What the workspace or organization holds for a host that the connecting
/// agent was not granted. Each kind is attached to an agent on a different
/// dashboard page, so `access_restricted` links by kind, never by host: a
/// custom secret on a host a registered app also serves must not be sent to
/// that app's page.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RestrictedCredential {
    /// A secret that would inject on the host.
    Secret(SecretKind),
    /// Connected accounts of the host's apps exist. Holds the apps this agent
    /// could be switched on for (each an [`InactiveApp`]); an empty list (every
    /// account already granted, or waiting on a reconnect) still means the
    /// host is credentialed, so the vault fallback stays off for it.
    AppConnections(Vec<InactiveApp>),
}

/// Which page attaches a secret: split like the dashboard (`type ===
/// "generic"` is the Custom tab, every other type an LLM key).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretKind {
    /// A `generic` secret: the agent's Connections page, Custom tab.
    Custom,
    /// A typed LLM key (`anthropic`, `openai`): the agent's Models page.
    LlmKey,
}

impl SecretKind {
    /// The kind of a secret of `secret_type`.
    #[must_use]
    pub fn of(secret_type: &str) -> Self {
        if secret_type == "generic" {
            Self::Custom
        } else {
            Self::LlmKey
        }
    }
}

/// The external vault a granted-but-unreadable secret's value comes from, when
/// that changes the fix: a vault-sourced value is fixed in the vault (or by
/// reconnecting it), not by re-entering it in OneCLI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnavailableVault {
    /// Resolved from Keeper Secrets Manager (`value_source = "keepersecurity"`).
    KeeperSecurity,
}

impl UnavailableVault {
    /// The vault for a secret's `value_source`, when it has its own guidance.
    #[must_use]
    pub fn of(value_source: &str) -> Option<Self> {
        match value_source {
            "keepersecurity" => Some(Self::KeeperSecurity),
            _ => None,
        }
    }
}

/// An app the agent could use by being switched on for it: a connected
/// account of `provider` in its workspace or organization that its grants do
/// not select and that needs no reconnect. One entry per app, and never an
/// account id or label: the agent only needs to know that turning it on is
/// the fix, and the user picks the account on the page it is sent to.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct InactiveApp {
    pub provider: String,
    /// Every such account is the organization's (shared with every
    /// workspace) rather than this workspace's own.
    pub shared_by_organization: bool,
}

/// The apps among `connections` the agent could be switched on for, in the
/// order their first account was connected (see [`InactiveApp`]).
fn inactive_apps(
    connections: &[db::GuidanceConnectionRow],
    selection: &db::InjectSelection,
) -> Vec<InactiveApp> {
    let mut inactive: Vec<InactiveApp> = Vec::new();
    let switchable = connections.iter().filter(|c| {
        !c.reauth_required && !selection.selects_connection(&c.id, &c.provider, &c.scope)
    });
    for c in switchable {
        let organization = c.scope == "organization";
        match inactive.iter_mut().find(|app| app.provider == c.provider) {
            Some(app) => app.shared_by_organization &= organization,
            None => inactive.push(InactiveApp {
                provider: c.provider.clone(),
                shared_by_organization: organization,
            }),
        }
    }
    inactive
}

/// The inactive app an uncredentialed auth failure on `hostname` + `path` is
/// about, if any: one of the apps that serves that request, so an account of
/// another app sharing the host (Calendar, for a Gmail path) is never offered.
#[must_use]
pub(crate) fn inactive_app_for<'a>(
    inactive: &'a [InactiveApp],
    hostname: &str,
    path: &str,
) -> Option<&'a InactiveApp> {
    inactive
        .iter()
        .find(|app| apps::provider_explains(&app.provider, hostname, path))
}

/// The secret half of [`PolicyEngineExt::restricted_credential`]: the kind of
/// secret in `secrets` that would inject on `hostname`. Same predicate as
/// injection (`secret_injects_on_host`), so a host no secret would ever inject
/// on (e.g. auth.openai.com) can't surface as a bogus `access_restricted`.
/// When one host has both, the custom secret wins: it was scoped to this host
/// on purpose, while a key's host follows from its type.
fn restricted_secret_kind(secrets: &[db::SecretRow], hostname: &str) -> Option<SecretKind> {
    secrets
        .iter()
        .filter(|s| {
            secret_inject::secret_injects_on_host(
                &s.type_,
                &s.host_pattern,
                s.metadata.as_ref(),
                hostname,
            )
        })
        .map(|s| SecretKind::of(&s.type_))
        .max_by_key(|kind| *kind == SecretKind::Custom)
}

/// What the secret side of a CONNECT resolution produced.
#[derive(Debug)]
pub struct SecretInjections {
    pub rules: Vec<InjectionRule>,
    /// A granted secret for this host was skipped because its value could not
    /// be produced: its kind (see [`ConnectResponse::credential_unavailable`]).
    pub unavailable: Option<SecretKind>,
    /// The vault that skipped secret's value comes from, when it has its own
    /// guidance (see [`ConnectResponse::credential_unavailable_vault`]).
    pub unavailable_vault: Option<UnavailableVault>,
}

/// Result of policy resolution for a CONNECT request.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ConnectResponse {
    pub intercept: bool,
    /// Plain credentials: never serialized. The shared cache carries them
    /// sealed, in `CachedConnect`.
    #[serde(skip)]
    pub injection_rules: Vec<InjectionRule>,
    #[serde(default)]
    pub app_connections: Vec<db::AppConnectionRow>,
    pub workspace_id: Option<String>,
    pub organization_id: Option<String>,
    pub agent_id: Option<String>,
    pub agent_name: Option<String>,
    pub agent_identifier: Option<String>,
    /// Set when the workspace or organization has a credential (secret or app
    /// connection) for this host that the agent can't access: what it is, so
    /// an upstream auth failure is answered with `access_restricted` pointing
    /// at the page that switches it on, instead of "connect the app".
    /// Same field name as when it was a bare bool, on purpose: during a rolling
    /// deploy an entry written by the other version fails to parse, which reads
    /// as a cache miss and re-resolves, rather than defaulting to "not restricted".
    #[serde(default)]
    pub access_restricted: Option<RestrictedCredential>,
    /// Set when the agent WAS granted a secret for this host but its value
    /// could not be produced (a decrypt failure, a 1Password reference that
    /// did not resolve), so nothing injected. An upstream auth failure is then
    /// answered with `credential_unavailable` instead of `access_restricted`:
    /// the agent has access, and the fix is re-entering the stored value on
    /// the page its kind names. A cache entry from a version without the field
    /// reads as `None`, the answer that version gave.
    #[serde(default)]
    pub credential_unavailable: Option<SecretKind>,
    /// With `credential_unavailable`: the external vault the unreadable value
    /// comes from, when the fix is there rather than re-entering it. A cache
    /// entry from a version without the field reads as `None`, which answers
    /// with the generic re-enter guidance that version gave.
    #[serde(default)]
    pub credential_unavailable_vault: Option<UnavailableVault>,
    /// Normalized plan name for quota enforcement ("free", "pro", "team",
    /// "enterprise").
    /// Set when ANY granted secret for this host was skipped because its value
    /// could not be produced, even when another one injected. Drives the
    /// `X-OneCLI-Credential: unavailable` response header and the request
    /// log's `extra_data.credential_unavailable`. A cache entry from a version
    /// without the field reads as `false`, the answer that version gave.
    #[serde(default)]
    pub credential_skipped: bool,
    /// The organization's usage tier label, as the usage meter gave it (see
    /// `usage_tier`).
    #[serde(default)]
    pub plan: String,
    /// Cloud-only: the published new-model policy rules for this connection (org
    /// and workspace scopes), loaded here (cached ~60s with the rest of this
    /// response) so the per-request decision path is DB-free. Empty when
    /// the engine is off, or before the org is backfilled.
    #[serde(default)]
    pub policy_rules_v2: db::PolicyV2Rules,
    /// Cloud-only: the apps this connection's workspace may reach, resolved
    /// here (cached ~60s with the rest of this response) so the per-request app
    /// pre-check is DB-free. Unrestricted (every app available) in OSS, when the
    /// org's availability mode is "open", or when enforcement is off.
    /// Its stored key is the previous version's name: this response is
    /// cached in the shared store, and a gateway of either version must
    /// read the other's entries with the restriction intact (a missing key
    /// reads as unrestricted).
    #[serde(default, rename = "available_apps")]
    pub reachable_apps: db::ReachableApps,
    /// On a non-injecting alias host (`apps::alias_host`, e.g.
    /// `login.salesforce.com`): the agent's connections of the provider that
    /// owns the alias, credentials stripped. Never injected — they exist so a
    /// failed request can be answered with the host the connection IS bound
    /// to, instead of a generic "no credentials" nudge. Empty elsewhere.
    #[serde(default)]
    pub alias_connections: Vec<db::AppConnectionRow>,
}

impl ConnectResponse {
    /// The vault the agent draws from, for the request log: its workspace
    /// when it resolved through its vault's profile (connect refuses a
    /// profile linked to any other vault), `None` for an agent with no
    /// profile row, which may also draw from the organization.
    #[must_use]
    pub fn vault_id(&self) -> Option<String> {
        self.policy_rules_v2
            .profile_id
            .as_ref()
            .and(self.workspace_id.clone())
    }
}

/// Result of per-request app connection resolution.
pub enum AppConnectionResult {
    /// Injection rules resolved from a single connection.
    Rules {
        rules: Vec<InjectionRule>,
        /// Token expiry (UNIX timestamp) from the resolved app connection, if known.
        token_expires_at: Option<i64>,
        /// Rewritten upstream host (e.g., Datadog us5 → api.us5.datadoghq.com).
        rewrite_host: Option<String>,
        /// Display label of the connection (e.g., email address for OAuth accounts).
        connection_label: Option<String>,
        /// Provider-specific request finalizer (e.g., SigV4 vs AssumeRole).
        finalizer: Option<apps::RequestFinalizer>,
        /// Provider-specific body transform (e.g., commit trailer injection).
        body_transform: Option<apps::BodyTransform>,
        /// Provider name of the resolved connection (e.g., "github-app", "datadog").
        /// Names the connection behind `connection_id` when that is set.
        /// Otherwise it is only the provider that happened to yield `rules`,
        /// so callers attribute by it only alongside a `Some` `connection_id`.
        provider: String,
        /// Access limit of THIS connection, the one that
        /// won injection. Carried here (rather than re-derived by a provider
        /// scan) so request-level enforcement applies the correct policy even
        /// when an agent has several same-provider connections.
        access_limit: Option<serde_json::Value>,
        /// Id of the connection that won injection for this request; `None`
        /// when no connection serves this path per the catalog (the
        /// non-serving wipe). Follows `access_limit`'s attribution law
        /// exactly — including its catch-all blind spot: rules that
        /// self-select by path at apply time can inject a credential whose id
        /// was wiped here. `Target::Connection` decisions bind to this id.
        connection_id: Option<String>,
        /// Connections whose credential is minted only once the request is
        /// ALLOWED — see [`PendingInjection`]. Their rules are absent from
        /// `rules` until then, so every "are there injections?" test must
        /// consider this too.
        pending: Vec<PendingInjection>,
    },
    /// No app connections available for this provider.
    NoConnections,
    /// Multiple connections exist and no header was provided — agent must pick.
    Ambiguous { connections: Vec<ConnectionChoice> },
    /// Multiple providers match the same request path — agent must pick.
    MultipleProviders { connections: Vec<ConnectionChoice> },
    /// The requested connection ID was not found — return the valid options.
    NotFound { connections: Vec<ConnectionChoice> },
    /// Every connection that could serve this request is bound to a DIFFERENT
    /// host than the one requested (a host-gated provider such as Salesforce,
    /// Snowflake or JFrog: `credential_host_field`). Nothing was injected — the
    /// gate refused, exactly as before — but the caller now knows WHY, and each
    /// choice carries the host the agent should have used. Informational: the
    /// request still proceeds uncredentialed (bare-suffix providers carry
    /// legitimate public traffic), and the choices are surfaced only when it
    /// then fails in a way the mismatch explains.
    HostMismatch { connections: Vec<ConnectionChoice> },
    /// The connection serving this request holds a credential its provider
    /// refused for good (`apps::CredentialRevoked`: a revoked refresh token,
    /// a GitHub App installation that is gone, a deleted key, a rotated
    /// secret): nothing can be injected until the user reconnects it. The
    /// request is answered with `connection_needs_reconnect` straight away,
    /// before any policy or approval hold, because approving it could only
    /// forward a dead token.
    NeedsReconnect { connection: ConnectionChoice },
}

/// How one app connection is resolved while the connection serving a
/// request is chosen. Only this module can make one (the field is private),
/// so a caller outside it can never ask for anything but what
/// [`PolicyEngineExt::resolve_app_injection_for_request`] does.
#[derive(Debug, Clone, Copy)]
pub struct AppResolve(AppResolveKind);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AppResolveKind {
    /// The real request: the credential is read, a token is resolved or
    /// refreshed, the built rules are cached.
    Full,
    /// No value at all: nothing is decrypted, no provider is called, no
    /// cache is read or written. See [`preview_connection_injections`].
    Preview,
}

/// Resolve one connection the way `resolve` says.
async fn resolve_connection(
    engine: &PolicyEngine,
    resolve: AppResolve,
    conn: &db::AppConnectionRow,
    hostname: &str,
    organization_id: &str,
    workspace_id: &str,
    cache: &dyn CacheStore,
) -> Result<AppConnectionResult, ConnectError> {
    match resolve.0 {
        AppResolveKind::Full => {
            engine
                .resolve_connection_injections(conn, hostname, organization_id, workspace_id, cache)
                .await
        }
        AppResolveKind::Preview => preview_connection_injections(conn, hostname),
    }
}

/// What [`PolicyEngineExt::resolve_connection_injections`] answers for
/// `conn`, as far as it can be told without the connection's credential.
/// It takes no engine and no cache, so it cannot decrypt, call a provider,
/// or read or write a cache entry.
///
/// The rules it returns have the real rules' paths and slots with an empty
/// value in each. They are for choosing the serving connection and for
/// "would anything inject", never for a request.
///
/// Two things only the credential can tell are not answered here:
/// - whether it is readable and still accepted by its provider (the real
///   resolve answers `NoConnections` or `NeedsReconnect` then). The preview
///   answers as if it is.
/// - the host a host-gated connection is bound to. That is an error here,
///   never a guess, so the caller says it could not decide.
fn preview_connection_injections(
    conn: &db::AppConnectionRow,
    hostname: &str,
) -> Result<AppConnectionResult, ConnectError> {
    if conn.credentials.is_none() {
        return Ok(AppConnectionResult::NoConnections);
    }
    // The same order as the real resolve: a scope that reaches nothing
    // answers before the host gate.
    if reaches_nothing(conn) {
        return Ok(reaches_nothing_result(conn));
    }
    if apps::credential_host_field(&conn.provider, hostname).is_some() {
        return Err(ConnectError::Internal(
            "the host this connection serves is inside its credential".to_string(),
        ));
    }
    Ok(serving_result(
        conn,
        connection_rule_shapes(conn, hostname, ""),
        None,
        None,
    ))
}

/// Whether the connection's scope reaches nothing at all.
fn reaches_nothing(conn: &db::AppConnectionRow) -> bool {
    context::hooks::request_scope().allows_nothing(conn.access_limit.as_ref())
}

/// The answer for a connection whose scope reaches nothing: no rule, and
/// the scope itself, so the request is refused for it.
fn reaches_nothing_result(conn: &db::AppConnectionRow) -> AppConnectionResult {
    AppConnectionResult::Rules {
        rules: Vec::new(),
        token_expires_at: None,
        rewrite_host: None,
        connection_label: conn.label.clone(),
        finalizer: None,
        body_transform: None,
        provider: conn.provider.clone(),
        access_limit: conn.access_limit.clone(),
        connection_id: Some(conn.id.clone()),
        pending: Vec::new(),
    }
}

/// The answer for a connection that serves with `rules`.
fn serving_result(
    conn: &db::AppConnectionRow,
    rules: Vec<InjectionRule>,
    token_expires_at: Option<i64>,
    rewrite_host: Option<String>,
) -> AppConnectionResult {
    AppConnectionResult::Rules {
        rules,
        token_expires_at,
        rewrite_host,
        connection_label: conn.label.clone(),
        finalizer: apps::finalizer_for_provider(&conn.provider),
        body_transform: apps::body_transform_for_provider(&conn.provider),
        provider: conn.provider.clone(),
        access_limit: conn.access_limit.clone(),
        connection_id: Some(conn.id.clone()),
        pending: Vec::new(),
    }
}

/// The apps the agent's vault may reach, as the build's app access hook
/// reads them. Shared by the connect resolve and the check, so both ask
/// the same hook for the same vault.
async fn reachable_apps(engine: &PolicyEngine, agent: &db::AgentRow) -> db::ReachableApps {
    context::hooks::app_access()
        .load(&engine.pool, &agent.organization_id, &agent.workspace_id)
        .await
}

/// The injection rule of one stored secret carrying `value`. Shared by the
/// real build and the check, which passes an empty value, so both have the
/// same path, slots and item.
fn secret_injection_rule(secret: &db::SecretRow, value: &str) -> InjectionRule {
    InjectionRule {
        path_pattern: secret
            .path_pattern
            .clone()
            .unwrap_or_else(|| "*".to_string()),
        injections: secret_inject::build_injections(
            &secret.type_,
            value,
            secret.injection_config.as_ref(),
            secret.metadata.as_ref(),
        ),
        // Only custom secrets are disambiguation candidates: LLM keys are
        // collapsed to one per provider before a rule is built.
        secret: (secret.type_ == "generic").then(|| inject::secret_choice::SecretRef {
            id: secret.id.clone(),
            name: secret.name.clone(),
            scope: secret.scope.clone(),
        }),
        item: Some(common::item_ref::ItemRef::secret(&secret.id)),
        allow_plain_http: secret.allow_plain_http,
    }
}

/// The injection rules of `conn` on `hostname` from the provider registry,
/// before any header or parameter read from the connection's metadata or
/// credential is added. Shared by the real build and the preview, so both
/// have the same paths.
fn connection_rule_shapes(
    conn: &db::AppConnectionRow,
    hostname: &str,
    token: &str,
) -> Vec<InjectionRule> {
    // Every rule below carries the connection's ref, so the request log
    // can name the connection that injected (it is cached with them).
    let item = Some(common::item_ref::ItemRef::app_connection(&conn.id));
    let mut rules: Vec<InjectionRule> =
        apps::build_app_injection_rules(&conn.provider, hostname, token)
            .into_iter()
            .map(|(path_pattern, injections)| InjectionRule {
                path_pattern,
                injections,
                secret: None,
                item: item.clone(),
                allow_plain_http: conn.allow_plain_http,
            })
            .collect();

    // For credential-only providers (no auth rules), ensure at least one
    // catch-all rule exists so credential headers/params have somewhere to attach.
    if rules.is_empty()
        && (!apps::credential_headers(&conn.provider).is_empty()
            || !apps::credential_params(&conn.provider).is_empty())
    {
        let capacity = apps::metadata_headers(&conn.provider).len()
            + apps::credential_headers(&conn.provider).len()
            + apps::credential_params(&conn.provider).len();
        rules.push(InjectionRule {
            path_pattern: "*".to_string(),
            injections: Vec::with_capacity(capacity),
            secret: None,
            item,
            allow_plain_http: conn.allow_plain_http,
        });
    }
    rules
}

/// Why a stored connection produced no usable credential.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenFailure {
    /// Nothing usable right now: unreadable credentials, a refused scoped
    /// mint, a disconnected row, or a failed refresh with no token to fall
    /// back to. The connection contributes nothing, as it always did.
    Unavailable,
    /// The provider refused the stored credential for good
    /// (`apps::CredentialRevoked`). Only the user reconnecting the account can
    /// fix it, so the request is answered with `connection_needs_reconnect`
    /// before any approval hold.
    NeedsReconnect,
}

/// Whether this connection's access limit asks for a narrowed credential.
/// Only the request scope hook reads the limit's shape; the default asks for
/// none. The deferral and the mint below both use this, so the two can never
/// disagree.
fn wants_narrowed_token(access_limit: Option<&serde_json::Value>) -> bool {
    context::hooks::request_scope().wants_narrowed_token(access_limit)
}

/// The refusal that asks the user to reconnect, if any: the provider refused
/// the connection's OWN (unscoped) mint for good. A narrowed mint
/// answers for an admin's policy, and a policy problem must never take the
/// whole connection down.
fn reconnect_refusal(error: &anyhow::Error, from_scoper: bool) -> Option<&apps::CredentialRevoked> {
    if from_scoper {
        return None;
    }
    error.downcast_ref::<apps::CredentialRevoked>()
}

/// Every app connection the agent's v2 allow rules select, regardless of
/// host: the shared pool behind `resolve_app_connections` (which keeps the
/// providers that inject on the host) and `resolve_alias_connections` (which
/// keeps the provider owning a non-injecting alias host).
async fn selected_app_connections(
    engine: &PolicyEngine,
    agent: &db::AgentRow,
    selection: &db::InjectSelection,
) -> Result<Vec<db::AppConnectionRow>, ConnectError> {
    let connections = match connection_pool(selection) {
        InjectionPool::RuleSelected => {
            // Rule-driven: the agent's allow rules name SPECIFIC connections
            // (`kind=connection`) and/or ALL connections of a provider at a
            // level (`kind=app` + `connection_scope`). Fetch the
            // ORG/WORKSPACE-fenced pool and keep the connections a rule
            // selects: a named id, or a (provider, scope) match. Attach the
            // scope each one may reach below. Org-fence on the FETCH → a
            // foreign id/scope can't pull a foreign connection.
            // Never outside the vault: the vault's rows and the organization
            // rows shared with it, then the second guard, so no rule (named
            // id, app + scope, boundary) can bring in another vault's row or
            // an organization row not shared.
            let shared = shared_with_vault(&engine.pool, agent).await?;
            let (own, linked) = tokio::join!(
                db::find_app_connections_by_workspace(&engine.pool, &agent.workspace_id),
                db::find_org_app_connections_by_ids(
                    &engine.pool,
                    &agent.organization_id,
                    &shared.app_connection_ids,
                ),
            );
            let mut merged = own.map_err(db_err)?;
            merged.extend(linked.map_err(db_err)?);
            db::within_vault(&mut merged, &agent.workspace_id, &shared.app_connection_ids);
            for row in &mut merged {
                row.vault_only = true;
            }
            merged.retain(|c| selection.selects_connection(&c.id, &c.provider, &c.scope));
            // Org-scoped credentials always inject; the `RequestScope` hook
            // decides whether an access limit is stamped on them.
            // Its default stamps none.
            stamp_access_limits(&mut merged, selection, context::hooks::request_scope());
            merged
        }
        // An agent with no rule-driven selection reaches no app connections
        // → none injected. As with secrets, WHICH connections an agent gets
        // comes solely from its v2 allow rules. The legacy per-agent grant
        // tables are dropped, and there is no all-mode fallback.
        InjectionPool::Empty => Vec::new(),
    };
    Ok(connections)
}

/// Stamp what each connection may reach: its own selected scope narrowed to
/// the organization's boundary.
///
/// Both halves matter. A grant that NAMES a connection carries its own scope
/// (already composed with the boundary while folding); a PROVIDER-LEVEL grant
/// carries none, and its connections are only known here — this is the first
/// point at which those ids exist, so it is the only place their boundary can
/// be applied. Re-applying a boundary already composed in the fold is a no-op:
/// intersection with a superset returns the same set.
fn stamp_access_limits(
    connections: &mut [db::AppConnectionRow],
    selection: &db::InjectSelection,
    scope: &dyn context::hooks::RequestScope,
) {
    for c in connections {
        // The single producer of a session policy (the row SELECTs hard-code
        // NULL). The default scope hook attaches none, so every per-request
        // scope check short-circuits on `None` and credentials inject
        // unscoped.
        c.access_limit = scope.attach(
            selection.boundaries.get(&c.id),
            selection.connections.get(&c.id).and_then(|p| p.as_ref()),
        );
    }
}

/// A connection whose injection rules are built only after the policy allows
/// the request.
///
/// Narrowed credentials (a GitHub installation token limited to specific
/// repositories) are minted live from the provider on every request and never
/// persisted. Building them during resolution meant a request the policy was
/// about to refuse still caused a real credential to be created upstream. The
/// selection — which connection wins, its policy, whether it injects at all —
/// needs none of that, so it happens up front and the mint waits.
///
/// Everything here is already-decrypted, request-scoped state; it never leaves
/// the process and is dropped with the request.
#[derive(Debug)]
pub struct PendingInjection {
    pub conn: db::AppConnectionRow,
    pub decrypted_json: Secret,
    pub hostname: String,
    pub cache_key: String,
    /// The organization `cache_key` is for: with the key, the slot the
    /// built rules are sealed for.
    pub organization_id: String,
    pub workspace_id: String,
}

/// Cached injection result including host rewrite, so cache hits preserve
/// routing. The rules are sealed ([`sealed`]): the shared cache never holds a
/// plain credential.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct CachedAppInjection {
    sealed_rules: Option<String>,
    rewrite_host: Option<String>,
    connection_label: Option<String>,
}

/// What the connect cache holds: the response without its plain rules, the
/// rules sealed, and what the entry is bound to ([`Bound`]). Built only by
/// [`store_connect`], read only by [`load_connect`].
#[derive(serde::Serialize)]
struct CachedConnectRef<'a> {
    bound: &'a Bound,
    response: &'a ConnectResponse,
    sealed_rules: Option<String>,
}

/// The owned read side of [`CachedConnectRef`].
#[derive(serde::Deserialize)]
struct CachedConnect {
    bound: Bound,
    response: ConnectResponse,
    sealed_rules: Option<String>,
}

/// Which proof may read a cached connect response. The entry itself says
/// it, so a key built for one proof never serves another.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Bound {
    /// An `oc_agent_` credential, by its id, with the moment it
    /// stops. Never the secret, and never a hash of it.
    Credential {
        token_id: String,
        expires_at_ms: Option<i64>,
    },
}

impl Bound {
    /// The binding for a response resolved for `agent`: the credential that
    /// found the row. `None` for a row found any other way: nothing is cached.
    fn of(agent: &db::AgentRow) -> Option<Self> {
        agent
            .credential_token_id
            .as_deref()
            .map(|token_id| Self::Credential {
                token_id: token_id.to_string(),
                expires_at_ms: agent.credential_expires_at_ms,
            })
    }
}

/// The outcome of reading the connect cache.
enum Loaded {
    Hit(Box<ConnectResponse>),
    Miss,
    /// The entry is this credential's, and the credential has stopped.
    Expired,
}

/// Cache a connect response with its rules sealed. A rule set that does not
/// seal is not cached at all, never cached plain.
async fn store_connect(
    crypto: &crypto::CryptoService,
    cache: &dyn CacheStore,
    slot: sealed::CacheSlot<'_>,
    bound: &Bound,
    response: &ConnectResponse,
) {
    match sealed::seal(crypto, slot, &response.injection_rules).await {
        Ok(sealed_rules) => {
            let entry = CachedConnectRef {
                bound,
                response,
                sealed_rules,
            };
            cache.set(slot.key, &entry, CACHE_TTL_SECS).await;
        }
        Err(e) => warn!(error = ?e, "connect response not cached: rules did not seal"),
    }
}

/// Read a cached connect response, opening its rules, only for the proof it
/// is bound to. Any other token, an entry that does not parse, or rules that
/// do not open read as a miss, and the miss resolves against the database,
/// which refuses a rotated token. A credential's entry past its expiry is
/// refused here, on the hit, so it stops on time with no signal.
async fn load_connect(
    crypto: &crypto::CryptoService,
    cache: &dyn CacheStore,
    slot: sealed::CacheSlot<'_>,
    token: &str,
    now_ms: i64,
) -> Loaded {
    let Some(entry) = cache.get::<CachedConnect>(slot.key).await else {
        return Loaded::Miss;
    };
    // Checked before any decrypt.
    match &entry.bound {
        Bound::Credential {
            token_id,
            expires_at_ms,
        } => {
            if credentials::agent_token_id(token) != Some(token_id.as_str()) {
                return Loaded::Miss;
            }
            if credentials::is_expired(*expires_at_ms, now_ms) {
                return Loaded::Expired;
            }
        }
    }
    let workspace_id = entry.response.workspace_id.clone().unwrap_or_default();
    let Some(rules) =
        sealed::open_or_miss(crypto, entry.sealed_rules.as_deref(), slot, &workspace_id).await
    else {
        return Loaded::Miss;
    };
    let mut response = entry.response;
    response.injection_rules = rules;
    Loaded::Hit(Box::new(response))
}

/// Test-only: cache a connect response exactly the way the resolver does for
/// an agent credential (`token` must be one), sealed with the key of [`PolicyEngine::test_stub`], for the
/// organization the key names.
#[cfg(test)]
pub async fn seed_connect_cache(
    cache: &dyn CacheStore,
    organization_id: &str,
    key: &str,
    token: &str,
    response: &ConnectResponse,
) {
    store_connect(
        &PolicyEngine::test_stub().crypto,
        cache,
        sealed::CacheSlot {
            organization_id,
            key,
        },
        &Bound::Credential {
            token_id: credentials::agent_token_id(token)
                .expect("an agent credential")
                .to_string(),
            expires_at_ms: None,
        },
        response,
    )
    .await;
}

/// A single app connection option returned in disambiguation responses.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ConnectionChoice {
    pub id: String,
    pub label: Option<String>,
    pub provider: String,
    pub display_name: Option<&'static str>,
    /// The host this connection's credential is bound to (host-gated providers
    /// only). Absent — and absent from the wire — everywhere else, so the
    /// existing 409/404 bodies and the `x-onecli-connections` header are
    /// unchanged for every provider that has no host gate.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

impl ConnectionChoice {
    pub fn from_row(row: &db::AppConnectionRow) -> Self {
        Self::for_connection(&row.id, &row.provider, row.label.clone())
    }

    /// The choice for an app connection known by id and provider (a request
    /// whose injected token named it, without its row in hand).
    pub fn for_connection(id: &str, provider: &str, label: Option<String>) -> Self {
        Self {
            id: id.to_string(),
            label,
            provider: provider.to_string(),
            display_name: apps::display_name_for_provider(provider),
            host: None,
        }
    }

    /// A custom (generic) secret offered as a choice. The label is the
    /// sanitized secret name: user-controlled text reaching the agent.
    pub fn from_secret(secret: &inject::secret_choice::SecretRef, host: &str) -> Self {
        Self {
            id: secret.id.clone(),
            label: Some(inject::secret_choice::display_label(&secret.name)),
            provider: CUSTOM_PROVIDER.to_string(),
            display_name: Some("Custom"),
            host: Some(host.to_string()),
        }
    }

    /// The same choice, annotated with the host its credential is bound to.
    #[must_use]
    pub fn with_host(mut self, host: Option<String>) -> Self {
        self.host = host;
        self
    }
}

/// `provider` value of a custom-secret [`ConnectionChoice`].
pub const CUSTOM_PROVIDER: &str = "custom";

/// Per-request outcome of choosing among the custom secrets on a host.
#[derive(Debug)]
pub enum SecretSelection {
    /// The secret rules to merge, at most one custom secret per slot.
    /// `app_pin` is the pin to hand the app resolver: `None` when it named a
    /// secret. `advertised` is every custom secret that collides on a slot on
    /// this host, listed in `x-onecli-connections` so the agent learns the
    /// ids before it hits a collision.
    Rules {
        rules: Vec<InjectionRule>,
        app_pin: Option<String>,
        advertised: Vec<ConnectionChoice>,
    },
    /// Two or more custom secrets fill one slot and no pin chose.
    Ambiguous(Vec<ConnectionChoice>),
    /// The pin names no allowed app connection or secret, and the custom
    /// secrets on this request collide, so it cannot be ignored.
    NotFound(Vec<ConnectionChoice>),
}

/// The colliding custom secrets on this host, as connection choices.
fn secret_choices(rules: &[InjectionRule], host: &str) -> Vec<ConnectionChoice> {
    inject::secret_choice::colliding_secrets(rules)
        .iter()
        .map(|s| ConnectionChoice::from_secret(s, host))
        .collect()
}

/// Choose among the custom secrets that would fill the same injection slot
/// for this request (see `inject::secret_choice`). `rules` and
/// `app_connections` are the agent's already-fenced pools, so a pin can
/// only ever select something the agent is allowed to use.
#[must_use]
pub fn select_secret_rules(
    rules: Vec<InjectionRule>,
    app_connections: &[db::AppConnectionRow],
    host: &str,
    request_path: Option<&str>,
    pin: Option<&str>,
) -> SecretSelection {
    use inject::secret_choice::{
        disambiguate_secret_rules, rules_name_secret, SecretDisambiguation,
    };

    let pin_is_secret = pin.is_some_and(|p| rules_name_secret(&rules, p));
    let pin_is_app = pin.is_some_and(|p| app_connections.iter().any(|c| c.id == p));
    let app_pin = if pin_is_secret {
        None
    } else {
        pin.map(str::to_string)
    };
    let advertised = secret_choices(&rules, host);
    match disambiguate_secret_rules(rules, request_path, pin.filter(|_| pin_is_secret)) {
        SecretDisambiguation::Resolved(rules) => SecretSelection::Rules {
            rules,
            app_pin,
            advertised,
        },
        SecretDisambiguation::Ambiguous(secrets) => {
            if pin.is_some() && !pin_is_app {
                // An unknown pin: answer like an unknown app connection id.
                let mut choices: Vec<ConnectionChoice> = app_connections
                    .iter()
                    .map(ConnectionChoice::from_row)
                    .collect();
                choices.extend(advertised);
                return SecretSelection::NotFound(choices);
            }
            SecretSelection::Ambiguous(
                secrets
                    .iter()
                    .map(|s| ConnectionChoice::from_secret(s, host))
                    .collect(),
            )
        }
    }
}

/// Extract the connection ID from request headers.
pub fn extract_connection_id(headers: &hyper::HeaderMap) -> Option<String> {
    headers
        .get(CONNECTION_ID_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
}

/// Re-encode serialized JSON as pure ASCII: every non-ASCII char becomes a
/// `\uXXXX` escape (surrogate pairs above the BMP). Non-ASCII only ever
/// appears inside JSON strings, where `\u` escapes are equivalent, so the
/// result parses to the same value. Needed because header bytes are not
/// UTF-8 on the wire: clients decode them as Latin-1 (RFC 9110 §5.5 calls
/// non-ASCII field values obsolete), so a raw UTF-8 label would reach the
/// agent as mojibake, and `HeaderValue::to_str` refuses it outright.
fn ascii_json(json: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(json.len());
    for c in json.chars() {
        if c.is_ascii() {
            out.push(c);
        } else {
            let mut buf = [0u16; 2];
            for unit in c.encode_utf16(&mut buf) {
                let _ = write!(out, "\\u{unit:04x}");
            }
        }
    }
    out
}

/// Inject the `x-onecli-connections` response header listing available connections.
///
/// `secret_choices` are custom secrets that collide on an injection slot on
/// this host (see [`SecretSelection::Rules`]); they are listed after the
/// apps. The JSON is ASCII-escaped so a non-ASCII label reads back intact.
pub fn inject_connections_header<B>(
    resp: &mut hyper::Response<B>,
    app_connections: &[db::AppConnectionRow],
    secret_choices: &[ConnectionChoice],
) {
    if app_connections.is_empty() && secret_choices.is_empty() {
        return;
    }
    let mut choices: Vec<ConnectionChoice> = app_connections
        .iter()
        .map(ConnectionChoice::from_row)
        .collect();
    choices.extend(secret_choices.iter().cloned());
    if let Ok(json) = serde_json::to_string(&choices) {
        match hyper::header::HeaderValue::from_str(&ascii_json(&json)) {
            Ok(val) => {
                resp.headers_mut().insert(CONNECTIONS_HEADER, val);
            }
            Err(e) => {
                tracing::debug!(error = %e, "failed to encode connections header");
            }
        }
    }
}

/// Errors from the connect resolution.
#[derive(Debug)]
pub enum ConnectError {
    /// Agent token is invalid (DB lookup found nothing).
    InvalidToken,
    /// An internal error occurred (DB query, decryption, etc.).
    Internal(String),
}

// ── PolicyEngine ───────────────────────────────────────────────────

// The `PolicyEngine` struct lives in `crate::context` (the shared state holds
// it); its resolution logic stays here, in this module's `impl` blocks.
// Re-exported so existing `connect::PolicyEngine` paths hold.
pub use context::PolicyEngine;

/// The CONNECT resolution surface of [`PolicyEngine`].
///
/// The struct itself lives in `context` (the shared state holds it);
/// this crate owns the resolution logic, expressed as an extension trait —
/// an inherent impl on a foreign type is not allowed. `pub(crate)` and
/// implemented only for `PolicyEngine`, so it adds no public API.
#[async_trait::async_trait]
pub trait PolicyEngineExt {
    /// Look up the agent a proxy credential proves.
    async fn find_agent(&self, agent_token: &str) -> Result<db::AgentRow, ConnectError>;

    /// Check an `oc_agent_` credential against its hashed row.
    async fn find_agent_by_credential(
        &self,
        agent_token: &str,
    ) -> Result<db::AgentRow, ConnectError>;

    /// Resolve what to do for an agent + host combination (without caching).
    async fn resolve_uncached(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
    ) -> Result<ConnectResponse, ConnectError>;

    /// The secrets the agent's rules select that inject on this host, as
    /// stored rows. Reads no value: nothing is decrypted and no outside
    /// source is asked.
    async fn select_secrets_for_host(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<Vec<db::SecretRow>, ConnectError>;

    /// Build injection rules from secrets matching this host.
    async fn resolve_secret_injections(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<SecretInjections, ConnectError>;

    /// Produce a secret's plaintext value from its source — the encrypted column
    /// (inline) or a live 1Password / Keeper reference. Returns `None` (after logging) when
    /// the value can't be produced, so the caller skips the secret exactly as it
    /// always has on a decrypt failure.
    async fn resolve_secret_value(
        &self,
        secret: &db::SecretRow,
        agent: &db::AgentRow,
    ) -> Option<Secret>;

    /// Fetch app connections matching providers for this host (deferred resolution).
    ///
    /// Returns the raw `AppConnectionRow` values filtered to providers that match
    /// the hostname. Decryption and injection rule building are deferred to
    /// per-request time via [`PolicyEngineExt::resolve_app_injection_for_request`] so that
    /// multi-connection disambiguation can happen with the `x-onecli-connection-id` header.
    async fn resolve_app_connections(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<Vec<db::AppConnectionRow>, ConnectError>;

    /// For a non-injecting alias host (`apps::alias_host`, e.g.
    /// `login.salesforce.com`), the agent's connections of the owning
    /// provider, credentials stripped. Used only to tell the agent which host
    /// its connection is actually bound to.
    async fn resolve_alias_connections(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<Vec<db::AppConnectionRow>, ConnectError>;

    #[expect(clippy::too_many_arguments)]
    async fn resolve_app_injection_for_request(
        &self,
        app_connections: &[db::AppConnectionRow],
        hostname: &str,
        request_path: Option<&str>,
        connection_id: Option<&str>,
        organization_id: &str,
        workspace_id: &str,
        cache: &dyn CacheStore,
    ) -> Result<AppConnectionResult, ConnectError>;

    /// The body of [`Self::resolve_app_injection_for_request`]: which
    /// connection serves the request, with each connection resolved the way
    /// `resolve` says. Callable only with an [`AppResolve`], which only this
    /// module can make.
    #[expect(clippy::too_many_arguments)]
    async fn select_app_injection(
        &self,
        app_connections: &[db::AppConnectionRow],
        hostname: &str,
        request_path: Option<&str>,
        connection_id: Option<&str>,
        organization_id: &str,
        workspace_id: &str,
        cache: &dyn CacheStore,
        resolve: AppResolve,
    ) -> Result<AppConnectionResult, ConnectError>;

    /// Resolve injection rules from a single app connection, with caching.
    /// Decrypts credentials, resolves/refreshes the access token, and builds
    /// injection rules. Results are cached per-connection to avoid redundant
    /// decryption on subsequent requests.
    async fn resolve_connection_injections(
        &self,
        conn: &db::AppConnectionRow,
        hostname: &str,
        organization_id: &str,
        workspace_id: &str,
        cache: &dyn CacheStore,
    ) -> Result<AppConnectionResult, ConnectError>;

    /// Materialize a deferred connection's injection rules — the credential
    /// mint the policy decision was allowed to precede. Called once the request
    /// is allowed; `None` means the credential could not be resolved.
    async fn materialize_pending(
        &self,
        pending: &PendingInjection,
        cache: &dyn CacheStore,
    ) -> Result<Vec<InjectionRule>, TokenFailure>;

    /// Resolve the credential and build the connection's injection rules, then
    /// cache them. The tail shared by immediate and deferred resolution, so the
    /// two can never drift. `None` = no usable credential.
    async fn build_connection_rules(
        &self,
        conn: &db::AppConnectionRow,
        decrypted_json: &str,
        hostname: &str,
        workspace_id: &str,
        slot: sealed::CacheSlot<'_>,
        cache: &dyn CacheStore,
    ) -> Result<(Vec<InjectionRule>, Option<String>, Option<i64>), TokenFailure>;

    /// What the workspace or org holds for this host that the agent's grants
    /// (`selection`) do not attach. Probed only when no secret injects for this
    /// agent, so an uncredentialed auth failure reads as "connected, but this
    /// agent lacks access" rather than "not connected", and names the page that
    /// fixes it. Secrets are checked before app connections, so a host with
    /// both reports the secret.
    async fn restricted_credential(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Option<RestrictedCredential>;

    /// Extract the access token from a connection's decrypted credentials,
    /// refreshing it when expired (or minting a scoped one when the policy
    /// requires it). Returns the effective token and its expiry, or why
    /// nothing may be injected.
    ///
    /// An OAuth `refresh_token` is spent only through [`crate::refresh`]
    /// serialized per connection across every instance; refreshed credentials
    /// are stored only over the ciphertext they were computed from.
    async fn resolve_access_token(
        &self,
        conn: &db::AppConnectionRow,
        json: &str,
        workspace_id: &str,
    ) -> Result<(String, Option<i64>), TokenFailure>;

    /// Resolve BYOC client credentials for refreshing a connection.
    ///
    /// Prefers the config that *minted* the connection (the provenance link):
    /// its refresh token is bound to that OAuth client, so refresh must reuse it
    /// even when the tier order below would now pick a different row (e.g. an
    /// org-minted connection whose workspace later added its own config). Falls
    /// back to the workspace's own AppConfig row, then the organization-level row
    /// (EE editions only), for connections with no link (env-minted, no-config
    /// methods, or pre-dating the link) *and* for a link that resolves but
    /// yields no usable pair (config disabled, wrong provider, or missing
    /// clientId/clientSecret). The org tier is consulted whenever the workspace
    /// tier yields no usable pair — row absent OR present but missing
    /// clientId/clientSecret — the same completeness semantics as the Node
    /// resolver's workspace → org chain. Returns
    /// `Some((client_id, client_secret))` when a usable pair exists.
    async fn resolve_byoc_credentials(
        &self,
        workspace_id: &str,
        provider: &str,
        connection_id: &str,
    ) -> Option<(String, String)>;

    /// Extract a usable `(client_id, client_secret)` pair from an AppConfig row.
    async fn extract_byoc_pair(&self, config: db::AppConfigRow) -> Option<(String, String)>;

    /// Org-level BYOC fallback: the app config of the workspace's organization.
    /// Org-level app configs are created only through the EE org surface, so on
    /// an OSS deployment there are no org rows and this degrades to `None`.
    async fn find_org_app_config(
        &self,
        workspace_id: &str,
        provider: &str,
    ) -> Option<db::AppConfigRow>;

    /// The GitHub App signing key a shared (derived) connection borrows from
    /// its still-connected source. `None` = no usable source: fail closed.
    async fn source_github_app_key(&self, conn: &db::AppConnectionRow) -> Option<String>;
}

#[async_trait::async_trait]
impl PolicyEngineExt for PolicyEngine {
    /// Look up the agent a proxy credential proves. The family is
    /// read from the prefix BEFORE any lookup: `oc_agent_` is checked against
    /// its hashed row, and every other token (an old `aoc_` token too) is
    /// refused without a query. So a managing key, a connect token
    /// or anything else is never compared with an agent's rows.
    async fn find_agent(&self, agent_token: &str) -> Result<db::AgentRow, ConnectError> {
        let agent = match Family::of(agent_token) {
            Family::Agent => self.find_agent_by_credential(agent_token).await?,
            family => {
                warn!(
                    family = family.as_str(),
                    "connect refused: not an agent credential"
                );
                return Err(ConnectError::InvalidToken);
            }
        };
        // No profile row, or a broken profile link, fails closed, refused
        // like an unknown token: never a resolved connect whose rules could
        // still allow. The reason is for the log only.
        if let db::AgentAccess::Broken(reason) = agent.access() {
            warn!(
                agent_id = %agent.id,
                workspace_id = %agent.workspace_id,
                reason = reason.as_str(),
                "connect refused: the agent has no working profile link"
            );
            return Err(ConnectError::InvalidToken);
        }
        Ok(agent)
    }

    /// Check an `oc_agent_` credential: read its id from the token,
    /// find the live row by that id, compare the HMAC of the whole token
    /// with the stored hash in constant time, then check the expiry. Every
    /// failure is the same refusal. Logs the credential's id at most, never
    /// the token or a hash.
    async fn find_agent_by_credential(
        &self,
        agent_token: &str,
    ) -> Result<db::AgentRow, ConnectError> {
        // No pepper: nothing can be checked, so nothing is accepted. The one
        // warning about it is written at start.
        if !self.credentials.can_hash() {
            debug!("connect refused: this gateway cannot check agent credentials");
            return Err(ConnectError::InvalidToken);
        }
        // Not exactly the shape: refused without a lookup.
        let token_id =
            credentials::agent_token_id(agent_token).ok_or(ConnectError::InvalidToken)?;
        let row = db::find_agent_by_credential_id(&self.pool, token_id)
            .await
            .map_err(db_err)?
            .ok_or(ConnectError::InvalidToken)?;
        let Some(matched) = self.credentials.matches(agent_token, &row.secret_hash) else {
            warn!(token_id = %token_id, "connect refused: agent credential does not match");
            return Err(ConnectError::InvalidToken);
        };
        if credentials::is_expired(row.agent.credential_expires_at_ms, credentials::now_ms()) {
            warn!(
                token_id = %token_id,
                agent_id = %row.agent.id,
                "connect refused: agent credential expired"
            );
            return Err(ConnectError::InvalidToken);
        }

        // After the answer is known, off the request's path. Neither write
        // decides anything: a failure is logged with ids only.
        if row.touch_due {
            let (pool, id) = (self.pool.clone(), row.credential_id.clone());
            tokio::spawn(async move {
                if let Err(e) = db::touch_agent_credential(&pool, &id).await {
                    warn!(credential_id = %id, error = %e, "could not record agent credential use");
                }
            });
        }
        if matched == PepperMatch::Old {
            if let Some(current) = self.credentials.hash(agent_token) {
                let (pool, id, old) = (
                    self.pool.clone(),
                    row.credential_id.clone(),
                    row.secret_hash.clone(),
                );
                tokio::spawn(async move {
                    if let Err(e) = db::rehash_agent_credential(&pool, &id, &old, &current).await {
                        warn!(credential_id = %id, error = %e, "could not rehash agent credential");
                    }
                });
            }
        }
        Ok(row.agent)
    }
    /// Resolve what to do for an agent + host combination (without caching).
    async fn resolve_uncached(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
    ) -> Result<ConnectResponse, ConnectError> {
        // Load the published new-model policy for this connection's scopes FIRST
        // (cached with the rest of ConnectResponse, so the per-request path never
        // touches the DB). The inject selection, which credentials the agent's
        // rules allow, is derived from these rules.
        //
        // A load failure REFUSES the CONNECT (like every other query here), so the
        // agent retries. So does a rule row the engine could only read in part
        // (`assemble::check_rows`): a partly read policy is never enforced.
        // Resolving empty instead would be doubly wrong: every request would
        // decide Allow AND a selective agent would get no credentials, both
        // cached for ~60s. An empty set from a good load means no rules are
        // published, which decides Allow (item permissions still apply).
        // The agent's vault profile. `find_agent` already refused an agent
        // with no profile row or a broken link.
        let profile_id = match agent.access() {
            db::AgentAccess::Profile(id) => id,
            db::AgentAccess::Broken(_) => return Err(ConnectError::InvalidToken),
        };
        let policy_rules_v2 = policy_engine::load_connect_v2(
            &self.pool,
            &agent.organization_id,
            &agent.workspace_id,
            Some(profile_id.as_str()),
        )
        .await
        .map_err(db_err)?;
        let inject_selection = policy_engine::derive_inject_selection(
            &policy_rules_v2,
            context::hooks::request_scope(),
        );

        let SecretInjections {
            rules: injection_rules,
            unavailable: secret_unavailable,
            unavailable_vault: secret_unavailable_vault,
        } = self
            .resolve_secret_injections(agent, hostname, &inject_selection)
            .await?;
        let app_connections = self
            .resolve_app_connections(agent, hostname, &inject_selection)
            .await?;
        let alias_connections = self
            .resolve_alias_connections(agent, hostname, &inject_selection)
            .await?;
        // Intercept when this host has a credential to inject. Enforcement does
        // NOT depend on this: `gateway.rs` forces MITM for every authenticated
        // agent, so a block / rate-limit / approval rule on an uncredentialed host
        // is intercepted and enforced regardless. Keeping a rule-derived term here
        // would only suppress the vault fallback (`gateway.rs` runs it when
        // `!intercept`) for hosts some rule happens to name — including rules
        // scoped to a different agent.
        let has_credentials = !injection_rules.is_empty() || !app_connections.is_empty();

        // Check if the workspace has credentials (secrets or app connections) for
        // this host that the agent's grants don't attach — surfaced as an
        // `access_restricted` error pointing at the attach surface instead of a
        // generic credential-not-found. Skipped when the agent WAS granted a
        // secret here whose value could not be read: that agent has access, and
        // telling it to attach a key it already holds sends the person to the
        // wrong fix (`credential_unavailable` answers instead).
        let credential_unavailable = secret_unavailable.filter(|_| injection_rules.is_empty());
        let credential_unavailable_vault =
            secret_unavailable_vault.filter(|_| credential_unavailable.is_some());
        let access_restricted = if injection_rules.is_empty() && credential_unavailable.is_none() {
            self.restricted_credential(agent, hostname, &inject_selection)
                .await
        } else {
            None
        };

        let plan = usage_tier(context::hooks::usage_meter(), agent).await;

        // Resolve which apps this workspace may connect, cached here
        // so the per-request pre-check is DB-free. "All available" with the
        // default app access hook.
        let reachable_apps = reachable_apps(self, agent).await;

        Ok(ConnectResponse {
            intercept: has_credentials
                || access_restricted.is_some()
                || credential_unavailable.is_some(),
            injection_rules,
            app_connections,
            workspace_id: Some(agent.workspace_id.clone()),
            organization_id: Some(agent.organization_id.clone()),
            agent_id: Some(agent.id.clone()),
            agent_name: Some(agent.name.clone()),
            agent_identifier: agent.identifier.clone(),
            access_restricted,
            credential_unavailable,
            credential_unavailable_vault,
            credential_skipped: secret_unavailable.is_some(),
            plan,
            policy_rules_v2,
            reachable_apps,
            alias_connections,
        })
    }
    /// The secrets the agent's rules select that inject on this host, as
    /// stored rows. Reads no value: nothing is decrypted and no outside
    /// source is asked.
    async fn select_secrets_for_host(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<Vec<db::SecretRow>, ConnectError> {
        let mut pool_secrets = if matches!(secret_pool(selection), InjectionPool::RuleSelected) {
            // Never outside the vault: the vault's own secrets and the
            // organization secrets shared with it, then the second guard. A
            // rule naming another vault's secret, an organization secret not
            // shared, or the organization level finds no row.
            let shared = shared_with_vault(&self.pool, agent).await?;
            let (own, linked) = tokio::join!(
                db::find_secrets_by_workspace(&self.pool, &agent.workspace_id),
                db::find_org_secrets_by_ids(&self.pool, &agent.organization_id, &shared.secret_ids),
            );
            let mut rows = own.map_err(db_err)?;
            rows.extend(linked.map_err(db_err)?);
            db::within_vault(&mut rows, &agent.workspace_id, &shared.secret_ids);
            rows
        } else {
            Vec::new()
        };

        let secrets = match secret_pool(selection) {
            InjectionPool::RuleSelected => {
                // Rule-driven: the agent's allow rules name specific secrets
                // (`secret_ids`) and/or "all secrets at a level"
                // (`secret_scopes`). NARROW the ORG/WORKSPACE-fenced candidate
                // pool to the named ids OR the named levels (a secret's own
                // `scope` — "organization" / "workspace"). The org-fence is on
                // the FETCH, so a rule naming another org's secret can't pull
                // it (the id simply isn't in the pool).
                pool_secrets.retain(|s| {
                    selection.secret_ids.contains(&s.id)
                        || selection.secret_scopes.contains(&s.scope)
                });
                pool_secrets
            }
            // An agent with no rule-driven selection injects nothing: WHICH
            // org/workspace secrets an agent gets comes solely from its v2 allow
            // rules (incl. the frozen equipment rules that mirror its old
            // grants). The legacy per-agent grant tables are dropped, and
            // there is no all-mode fallback.
            InjectionPool::Empty => Vec::new(),
        };

        let matching: Vec<_> = secrets
            .into_iter()
            .filter(|s| {
                // Injection covers every host this secret's credential is valid on —
                // a SUBSET of the set enforcement resolves (`db::find_secret_hosts`),
                // so a policy rule on the secret can never fall short of injection
                // (the OpenAI multi-host bypass class). The subset is the
                // auth.openai.com carve-out: real OAuth logins are forwarded
                // untouched, while enforcement stays wide.
                secret_inject::secret_injects_on_host(
                    &s.type_,
                    &s.host_pattern,
                    s.metadata.as_ref(),
                    hostname,
                )
            })
            .collect();

        Ok(matching)
    }
    /// Build injection rules from secrets matching this host.
    async fn resolve_secret_injections(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<SecretInjections, ConnectError> {
        let matching = self
            .select_secrets_for_host(agent, hostname, selection)
            .await?;

        // One credential per LLM provider type, workspace over organization,
        // for INJECTION only. The org and workspace pools are concatenated
        // above, and two Anthropic credentials in different auth modes emit
        // different header shapes, so the later rule does not override the
        // earlier one and the ORG key ends up on the wire; see
        // `one_credential_per_llm_provider` for the mechanism.
        let injectable = secret_inject::one_credential_per_llm_provider(&matching);

        let mut rules = Vec::with_capacity(injectable.len());
        let mut unavailable = None;
        let mut unavailable_vault = None;
        for secret in injectable {
            // Resolve the value from its source (inline column, or a live
            // 1Password / Keeper reference); a failure skips the secret, exactly as a decrypt
            // failure always has, and is remembered so an upstream auth failure
            // is answered with the truth (a granted credential that could not
            // be read) instead of "this agent has no access".
            let Some(value) = self.resolve_secret_value(secret, agent).await else {
                unavailable = Some(SecretKind::of(&secret.type_));
                unavailable_vault = UnavailableVault::of(&secret.value_source);
                continue;
            };

            // OAuth token refresh applies only to inline OpenAI secrets; a
            // 1Password- or Keeper-sourced value is always a raw API key (api-key metadata).
            let is_openai_oauth = secret.value_source != "onepassword"
                && secret.value_source != "keepersecurity"
                && secret.type_ == "openai"
                && secret_inject::is_oauth_mode(secret.metadata.as_ref());

            let effective_value = if is_openai_oauth {
                match secret_inject::refresh_openai_oauth_if_expired(
                    &self.crypto,
                    &self.pool,
                    value.expose(),
                    &agent.organization_id,
                    &secret.id,
                )
                .await
                {
                    Some(refreshed) => Secret::new(refreshed),
                    None => value,
                }
            } else {
                value
            };

            rules.push(secret_injection_rule(secret, effective_value.expose()));
        }

        Ok(SecretInjections {
            rules,
            unavailable,
            unavailable_vault,
        })
    }
    /// Produce a secret's plaintext value from its source — the encrypted column
    /// (inline) or a live 1Password / Keeper reference. Returns `None` (after logging) when
    /// the value can't be produced, so the caller skips the secret exactly as it
    /// always has on a decrypt failure.
    async fn resolve_secret_value(
        &self,
        secret: &db::SecretRow,
        agent: &db::AgentRow,
    ) -> Option<Secret> {
        let workspace_id = agent.workspace_id.as_str();
        match secret.value_source.as_str() {
            "onepassword" => {
                let Some(op_ref) = secret.op_ref.as_deref() else {
                    warn!(
                        host_pattern = %secret.host_pattern,
                        secret_type = %secret.type_,
                        "skipping 1Password secret: missing op_ref"
                    );
                    return None;
                };
                match self.onepassword.resolve_ref(workspace_id, op_ref).await {
                    Ok(v) => Some(Secret::new(v)),
                    Err(e) => {
                        warn!(
                            host_pattern = %secret.host_pattern,
                            secret_type = %secret.type_,
                            error = %e,
                            "skipping secret: 1Password resolution failed"
                        );
                        None
                    }
                }
            }
            "keepersecurity" => {
                let Some(keepersecurity_ref) = secret.keepersecurity_ref.as_deref() else {
                    warn!(
                        host_pattern = %secret.host_pattern,
                        secret_type = %secret.type_,
                        "skipping keepersecurity secret: missing keepersecurity_ref"
                    );
                    return None;
                };
                match self
                    .keepersecurity
                    .resolve_ref(workspace_id, keepersecurity_ref)
                    .await
                {
                    Ok(v) => Some(Secret::new(v)),
                    Err(e) => {
                        warn!(
                            host_pattern = %secret.host_pattern,
                            secret_type = %secret.type_,
                            error = %e,
                            "skipping secret: keepersecurity resolution failed"
                        );
                        None
                    }
                }
            }
            _ => {
                let Some(encrypted) = secret.encrypted_value.as_deref() else {
                    warn!(
                        host_pattern = %secret.host_pattern,
                        secret_type = %secret.type_,
                        "skipping secret: inline secret has no stored value"
                    );
                    return None;
                };
                // Both secret pools are fetched fenced to the agent's
                // organization, so it is the secret's owner organization.
                let owner = owners::SECRET_VALUE.owner(&agent.organization_id, &secret.id);
                match self.crypto.decrypt(encrypted, &owner).await {
                    Ok(v) => Some(v),
                    Err(e) => {
                        warn!(
                            host_pattern = %secret.host_pattern,
                            secret_type = %secret.type_,
                            error = ?e,
                            "skipping secret: decryption failed (wrong key or format mismatch)"
                        );
                        None
                    }
                }
            }
        }
    }
    /// Fetch app connections matching providers for this host (deferred resolution).
    ///
    /// Returns the raw `AppConnectionRow` values filtered to providers that match
    /// the hostname. Decryption and injection rule building are deferred to
    /// per-request time via [`PolicyEngineExt::resolve_app_injection_for_request`] so that
    /// multi-connection disambiguation can happen with the `x-onecli-connection-id` header.
    async fn resolve_app_connections(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<Vec<db::AppConnectionRow>, ConnectError> {
        let providers = apps::providers_for_host(hostname);
        if providers.is_empty() {
            debug!(host = %hostname, "app_connections: no provider for host");
            return Ok(vec![]);
        }
        debug!(host = %hostname, providers = ?providers, "app_connections: matched providers");

        let matching: Vec<db::AppConnectionRow> = selected_app_connections(self, agent, selection)
            .await?
            .into_iter()
            .filter(|c| providers.contains(&c.provider.as_str()))
            .collect();

        debug!(host = %hostname, count = matching.len(), "app_connections: deferred connections");
        Ok(matching)
    }

    async fn resolve_alias_connections(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<Vec<db::AppConnectionRow>, ConnectError> {
        let Some(alias) = apps::alias_host(hostname) else {
            return Ok(Vec::new());
        };
        Ok(selected_app_connections(self, agent, selection)
            .await?
            .into_iter()
            .filter(|c| c.provider == alias.provider)
            .map(|mut c| {
                // Guidance only — never injected, so the credential has no
                // business riding along in the cached response.
                c.credentials = None;
                c
            })
            .collect())
    }

    async fn resolve_app_injection_for_request(
        &self,
        app_connections: &[db::AppConnectionRow],
        hostname: &str,
        request_path: Option<&str>,
        connection_id: Option<&str>,
        organization_id: &str,
        workspace_id: &str,
        cache: &dyn CacheStore,
    ) -> Result<AppConnectionResult, ConnectError> {
        self.select_app_injection(
            app_connections,
            hostname,
            request_path,
            connection_id,
            organization_id,
            workspace_id,
            cache,
            AppResolve(AppResolveKind::Full),
        )
        .await
    }

    async fn select_app_injection(
        &self,
        app_connections: &[db::AppConnectionRow],
        hostname: &str,
        request_path: Option<&str>,
        connection_id: Option<&str>,
        organization_id: &str,
        workspace_id: &str,
        cache: &dyn CacheStore,
        resolve: AppResolve,
    ) -> Result<AppConnectionResult, ConnectError> {
        if app_connections.is_empty() {
            return Ok(AppConnectionResult::NoConnections);
        }

        // If a specific connection ID is requested, use that one
        if let Some(conn_id) = connection_id {
            let Some(conn) = app_connections.iter().find(|c| c.id == conn_id) else {
                // Connection was removed or access revoked — return the valid options
                return Ok(AppConnectionResult::NotFound {
                    connections: app_connections
                        .iter()
                        .map(ConnectionChoice::from_row)
                        .collect(),
                });
            };
            // A pinned id only decides WHICH account to use — it cannot decide
            // which PROVIDER serves the path. On a path-scoped shared host
            // (www.googleapis.com: Gmail /gmail/*, Calendar /calendar/*,
            // Drive /drive/*) an id naming a different provider than the
            // request path builds rules that self-select to a path this
            // request isn't on, so NOTHING injects and the upstream 401
            // surfaces as a bogus `access_restricted` — a credential the
            // agent HAS looks unattached. When another attached connection
            // does serve this path, ignore the mismatched pin and fall through
            // to path narrowing below.
            let pin_serves = provider_serves_request(&conn.provider, hostname, request_path);
            let another_serves = || {
                app_connections.iter().any(|c| {
                    c.id != conn.id && provider_serves_request(&c.provider, hostname, request_path)
                })
            };
            if pin_serves || !another_serves() {
                let result = resolve_connection(
                    self,
                    resolve,
                    conn,
                    hostname,
                    organization_id,
                    workspace_id,
                    cache,
                )
                .await?;
                // Same rule as the unpinned paths: a dead connection only
                // answers for a request its provider actually serves.
                if matches!(result, AppConnectionResult::NeedsReconnect { .. }) && !pin_serves {
                    return Ok(AppConnectionResult::NoConnections);
                }
                return Ok(result);
            }
            debug!(
                connection_id = %conn.id,
                provider = %conn.provider,
                host = %hostname,
                "pinned connection does not serve this request path; falling back to path narrowing"
            );
        }

        // On path-scoped shared hosts (e.g. www.googleapis.com, where Gmail,
        // Calendar and Drive coexist by path), narrow to the connections whose
        // provider serves THIS request path before the ambiguity check — so two
        // same-provider connections (e.g. two Gmail accounts) don't make
        // Calendar/Drive requests, which are unambiguous by path, falsely
        // ambiguous. Dedicated hosts and no-path cases fall through unchanged.
        let candidates = narrow_connections_by_path(app_connections, hostname, request_path);
        let app_connections: &[db::AppConnectionRow] = &candidates;

        // Single connection — use it directly. Its rules always merge (they
        // self-select by path at apply time), but the winner metadata is
        // dropped when the provider does not serve this request's path — a
        // lone Calendar connection on a `/youtube/` request must not donate
        // its access limit, finalizer, or host rewrite.
        if app_connections.len() == 1 {
            let conn = &app_connections[0];
            let mut result = resolve_connection(
                self,
                resolve,
                conn,
                hostname,
                organization_id,
                workspace_id,
                cache,
            )
            .await?;
            // A dead connection whose provider does not serve this path (a lone
            // Gmail account on a `/youtube/` request) is not this request's
            // problem: report nothing, as if it had no credential.
            if let AppConnectionResult::NeedsReconnect { connection } = &result {
                if !provider_serves_request(&connection.provider, hostname, request_path) {
                    return Ok(AppConnectionResult::NoConnections);
                }
            }
            if let AppConnectionResult::Rules {
                provider,
                rewrite_host,
                connection_label,
                finalizer,
                body_transform,
                access_limit,
                connection_id,
                ..
            } = &mut result
            {
                if !provider_serves_request(provider, hostname, request_path) {
                    *rewrite_host = None;
                    *connection_label = None;
                    *finalizer = None;
                    *body_transform = None;
                    *access_limit = None;
                    *connection_id = None;
                }
            }
            return Ok(result);
        }

        // Multiple connections — check for ambiguity per provider
        // Group by provider; if each provider has exactly 1 connection, no ambiguity
        let mut by_provider: std::collections::HashMap<&str, Vec<&db::AppConnectionRow>> =
            std::collections::HashMap::new();
        for conn in app_connections {
            by_provider
                .entry(conn.provider.as_str())
                .or_default()
                .push(conn);
        }

        if by_provider.values().all(|conns| conns.len() == 1) {
            // Check for cross-provider path overlap before resolving
            if let Some(path) = request_path {
                let matching_providers: Vec<&str> = by_provider
                    .keys()
                    .copied()
                    .filter(|provider| {
                        apps::provider_matches_host_and_path(provider, hostname, path)
                    })
                    .collect();

                if matching_providers.len() > 1 {
                    let connections = app_connections
                        .iter()
                        .filter(|c| matching_providers.contains(&c.provider.as_str()))
                        .map(ConnectionChoice::from_row)
                        .collect();
                    return Ok(AppConnectionResult::MultipleProviders { connections });
                }
            }

            // Each provider has exactly one connection — no ambiguity, resolve all
            let mut rules = Vec::new();
            let mut earliest_expires_at: Option<i64> = None;
            let mut resolved_rewrite_host: Option<String> = None;
            let mut resolved_label: Option<String> = None;
            let mut resolved_finalizer: Option<apps::RequestFinalizer> = None;
            let mut resolved_body_transform: Option<apps::BodyTransform> = None;
            let mut resolved_provider: Option<String> = None;
            let mut resolved_access_limit: Option<serde_json::Value> = None;
            let mut resolved_connection_id: Option<String> = None;
            let mut all_pending: Vec<PendingInjection> = Vec::new();
            // Host-gated connections that refused this request. Reported only
            // when NO connection injects: a serving sibling makes the mismatch
            // irrelevant to this request (the credential in play is the
            // sibling's), and surfacing it would mislead.
            let mut host_mismatches: Vec<ConnectionChoice> = Vec::new();
            for conn in app_connections {
                match resolve_connection(
                    self,
                    resolve,
                    conn,
                    hostname,
                    organization_id,
                    workspace_id,
                    cache,
                )
                .await?
                {
                    AppConnectionResult::Rules {
                        rules: r,
                        token_expires_at,
                        rewrite_host,
                        connection_label,
                        finalizer,
                        body_transform,
                        provider,
                        access_limit,
                        connection_id,
                        pending,
                    } => {
                        rules.extend(r);
                        all_pending.extend(pending);
                        // Tie ALL winner metadata to the connection that actually
                        // serves THIS request — not merely the first to yield
                        // rules. A non-serving connection (e.g. a GitHub
                        // connection on a Dropbox request) still returns `Rules`
                        // carrying its own policy/finalizer/rewrite, and adopting
                        // those would mis-apply them to a request it doesn't own.
                        if provider_serves_request(&provider, hostname, request_path) {
                            if rewrite_host.is_some() {
                                resolved_rewrite_host = rewrite_host;
                            }
                            if resolved_label.is_none() {
                                resolved_label = connection_label;
                            }
                            if finalizer.is_some() {
                                resolved_finalizer = finalizer;
                            }
                            if body_transform.is_some() {
                                resolved_body_transform = body_transform;
                            }
                            resolved_access_limit = access_limit;
                            resolved_connection_id = connection_id;
                            // The serving connection names the app, not
                            // merely the first connection to yield rules.
                            resolved_provider = Some(provider);
                        } else if resolved_provider.is_none() {
                            resolved_provider = Some(provider);
                        }
                        match (earliest_expires_at, token_expires_at) {
                            (None, exp) => earliest_expires_at = exp,
                            (Some(cur), Some(exp)) if exp < cur => earliest_expires_at = Some(exp),
                            _ => {}
                        }
                    }
                    AppConnectionResult::HostMismatch { connections } => {
                        host_mismatches.extend(connections);
                    }
                    // The connection that serves THIS request is dead: say so
                    // rather than forwarding without it. A dead connection of
                    // another provider (a Gmail account on a Calendar call)
                    // contributes nothing, exactly like `NoConnections`.
                    AppConnectionResult::NeedsReconnect { connection } => {
                        if provider_serves_request(&connection.provider, hostname, request_path) {
                            return Ok(AppConnectionResult::NeedsReconnect { connection });
                        }
                    }
                    // Nothing to merge from this connection.
                    AppConnectionResult::NoConnections
                    | AppConnectionResult::Ambiguous { .. }
                    | AppConnectionResult::MultipleProviders { .. }
                    | AppConnectionResult::NotFound { .. } => {}
                }
            }
            if rules.is_empty() && all_pending.is_empty() && !host_mismatches.is_empty() {
                return Ok(AppConnectionResult::HostMismatch {
                    connections: host_mismatches,
                });
            }
            return Ok(AppConnectionResult::Rules {
                rules,
                token_expires_at: earliest_expires_at,
                rewrite_host: resolved_rewrite_host,
                connection_label: resolved_label,
                finalizer: resolved_finalizer,
                body_transform: resolved_body_transform,
                provider: resolved_provider.unwrap_or_default(),
                access_limit: resolved_access_limit,
                connection_id: resolved_connection_id,
                pending: all_pending,
            });
        }

        // Truly ambiguous — return all connections for the caller to report
        Ok(AppConnectionResult::Ambiguous {
            connections: app_connections
                .iter()
                .map(ConnectionChoice::from_row)
                .collect(),
        })
    }
    /// Resolve injection rules from a single app connection, with caching.
    /// Decrypts credentials, resolves/refreshes the access token, and builds
    /// injection rules. Results are cached per-connection to avoid redundant
    /// decryption on subsequent requests.
    async fn resolve_connection_injections(
        &self,
        conn: &db::AppConnectionRow,
        hostname: &str,
        organization_id: &str,
        workspace_id: &str,
        cache: &dyn CacheStore,
    ) -> Result<AppConnectionResult, ConnectError> {
        let cache_key = injection_cache_key(organization_id, workspace_id, conn, hostname);
        let slot = sealed::CacheSlot {
            organization_id,
            key: &cache_key,
        };

        let cached = match cache.get::<CachedAppInjection>(&cache_key).await {
            Some(entry) => sealed::open_or_miss(
                &self.crypto,
                entry.sealed_rules.as_deref(),
                slot,
                workspace_id,
            )
            .await
            .map(|rules| (rules, entry)),
            None => None,
        };
        if let Some((rules, cached)) = cached {
            // A warm entry already holds the built rules (credential included),
            // so there is nothing left to defer — the provider call this
            // request would have made already happened for an earlier one.
            debug!(connection_id = %conn.id, "app injection: cache hit");
            return Ok(AppConnectionResult::Rules {
                rules,
                token_expires_at: None,
                rewrite_host: cached.rewrite_host,
                connection_label: cached.connection_label,
                finalizer: apps::finalizer_for_provider(&conn.provider),
                body_transform: apps::body_transform_for_provider(&conn.provider),
                provider: conn.provider.clone(),
                access_limit: conn.access_limit.clone(),
                connection_id: Some(conn.id.clone()),
                pending: Vec::new(),
            });
        }

        let Some(ref encrypted_creds) = conn.credentials else {
            return Ok(AppConnectionResult::NoConnections);
        };

        let owner = owners::APP_CONNECTION_CREDENTIALS.owner(&conn.owner_org_id, &conn.id);
        let decrypted_json = match self.crypto.decrypt(encrypted_creds, &owner).await {
            Ok(v) => v,
            Err(e) => {
                warn!(
                    connection_id = %conn.id,
                    provider = %conn.provider,
                    error = ?e,
                    "app connection decrypt failed (wrong key or format mismatch)"
                );
                return Ok(AppConnectionResult::NoConnections);
            }
        };

        // Parse credentials once — reused below for the host gate, credential
        // headers/params, and host rewrite.
        let creds: Option<serde_json::Value> = serde_json::from_str(decrypted_json.expose())
            .map_err(|e| {
                warn!(provider = %conn.provider, error = %e, "failed to parse app connection credentials JSON");
            })
            .ok();

        // A scope that reaches nothing needs no credential at all — resolving
        // one could only produce access it may not use. Return early WITH the
        // scope, so the request is refused for it (`hooks::refuse_empty_scope`)
        // rather than quietly proceeding uncredentialed, which would read as
        // unmanaged traffic and escape the deny-defaults.
        //
        // Ordered BEFORE the host gate on purpose: a deny-all scope must refuse
        // the request whatever host it went to, and the gate's soft
        // `HostMismatch` (which lets the request proceed uncredentialed) would
        // otherwise let a wrong-host request slip past an explicit deny.
        if reaches_nothing(conn) {
            return Ok(reaches_nothing_result(conn));
        }

        // For rules with `credential_host_field` (e.g. JFrog's wildcard
        // `*.jfrog.io`), inject ONLY when the request host equals the
        // connection's exact stored host. This runs BEFORE token resolution,
        // rule building, and caching, so a mismatch yields no injection and
        // writes no cache entry — the token can never leak to another tenant.
        //
        // The caller learns the refusal happened and which host WOULD have
        // been served. Logged at info (not debug) so the failure class is
        // visible in production.
        if let HostGate::Mismatch { bound_host } =
            credential_host_gate(&conn.provider, creds.as_ref(), hostname)
        {
            info!(
                connection_id = %conn.id,
                provider = %conn.provider,
                requested_host = %hostname,
                bound_host = bound_host.as_deref().unwrap_or("-"),
                "credential host mismatch: request host does not match the connection's bound host; no injection"
            );
            return Ok(AppConnectionResult::HostMismatch {
                connections: vec![ConnectionChoice::from_row(conn).with_host(bound_host)],
            });
        }

        // Defer the credential when the provider mints a RESOURCE-SCOPED one:
        // that is a live provider call, per request, for a credential that is
        // never persisted — so it must not happen for a request the policy is
        // about to refuse. Selection is unaffected: everything the decision
        // needs (which connection wins, its policy, whether it injects) is
        // already known, and `ResolvedRules::injects` preserves `has_injections`.
        //
        // Only this shape defers. An ordinary expired-token refresh is
        // persisted and would be needed by the next allowed request anyway, so
        // deferring it would buy nothing. Session policies are EE grant data,
        // so an OSS deployment never defers.
        // The scoper is keyed by CREDENTIAL type (`github_app`), which lives in
        // the credentials payload — not by provider name (`github-app`), which
        // would silently match nothing and defer nothing.
        let cred_type = creds
            .as_ref()
            .and_then(|c| c.get("type"))
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let needs_token = apps::needs_access_token(&conn.provider);
        if needs_token
            && context::hooks::request_scope().mints_narrowed_token(cred_type)
            && wants_narrowed_token(conn.access_limit.as_ref())
            && !apps::host_has_intercept_rules(hostname)
        {
            return Ok(AppConnectionResult::Rules {
                rules: Vec::new(),
                token_expires_at: None,
                rewrite_host: creds.and_then(|c| apps::rewrite_host(&conn.provider, &c, hostname)),
                connection_label: conn.label.clone(),
                finalizer: apps::finalizer_for_provider(&conn.provider),
                body_transform: apps::body_transform_for_provider(&conn.provider),
                provider: conn.provider.clone(),
                access_limit: conn.access_limit.clone(),
                connection_id: Some(conn.id.clone()),
                pending: vec![PendingInjection {
                    conn: conn.clone(),
                    decrypted_json,
                    hostname: hostname.to_string(),
                    cache_key,
                    organization_id: organization_id.to_string(),
                    workspace_id: workspace_id.to_string(),
                }],
            });
        }

        let (rules, rewrite_host, expires_at) = match self
            .build_connection_rules(
                conn,
                decrypted_json.expose(),
                hostname,
                workspace_id,
                slot,
                cache,
            )
            .await
        {
            Ok(built) => built,
            Err(TokenFailure::NeedsReconnect) => {
                return Ok(AppConnectionResult::NeedsReconnect {
                    connection: ConnectionChoice::from_row(conn),
                });
            }
            Err(TokenFailure::Unavailable) => return Ok(AppConnectionResult::NoConnections),
        };

        Ok(serving_result(conn, rules, expires_at, rewrite_host))
    }
    /// Materialize a deferred connection's injection rules — the credential
    /// mint the policy decision was allowed to precede. Called once the request
    /// is allowed; `Err` says why the credential could not be resolved.
    async fn materialize_pending(
        &self,
        pending: &PendingInjection,
        cache: &dyn CacheStore,
    ) -> Result<Vec<InjectionRule>, TokenFailure> {
        self.build_connection_rules(
            &pending.conn,
            pending.decrypted_json.expose(),
            &pending.hostname,
            &pending.workspace_id,
            sealed::CacheSlot {
                organization_id: &pending.organization_id,
                key: &pending.cache_key,
            },
            cache,
        )
        .await
        .map(|(rules, _, _)| rules)
    }
    /// Resolve the credential and build the connection's injection rules, then
    /// cache them. The tail shared by immediate and deferred resolution, so the
    /// two can never drift. `Err` = no usable credential, and why.
    async fn build_connection_rules(
        &self,
        conn: &db::AppConnectionRow,
        decrypted_json: &str,
        hostname: &str,
        workspace_id: &str,
        slot: sealed::CacheSlot<'_>,
        cache: &dyn CacheStore,
    ) -> Result<(Vec<InjectionRule>, Option<String>, Option<i64>), TokenFailure> {
        let creds: Option<serde_json::Value> = serde_json::from_str(decrypted_json).ok();
        let needs_token = apps::needs_access_token(&conn.provider);
        let (token, expires_at) = if needs_token {
            self.resolve_access_token(conn, decrypted_json, workspace_id)
                .await?
        } else {
            (String::new(), None)
        };

        let mut rules = connection_rule_shapes(conn, hostname, &token);

        // Inject metadata-driven headers defined in the provider registry
        if let Some(ref metadata) = conn.metadata {
            for mh in apps::metadata_headers(&conn.provider) {
                if let Some(value) = metadata.get(mh.metadata_key).and_then(|v| v.as_str()) {
                    for rule in &mut rules {
                        rule.injections.push(Injection::SetHeader {
                            name: mh.header_name.to_string(),
                            value: value.to_string().into(),
                        });
                    }
                }
            }
        }

        // Inject credential-driven headers (e.g., DD-API-KEY from credentials.apiKey)
        if let Some(ref creds) = creds {
            for ch in apps::credential_headers(&conn.provider) {
                if let Some(value) = creds.get(ch.credential_field).and_then(|v| v.as_str()) {
                    for rule in &mut rules {
                        rule.injections.push(Injection::SetHeader {
                            name: ch.header_name.to_string(),
                            value: value.to_string().into(),
                        });
                    }
                }
            }

            // Inject credential-driven query params (e.g., Trello's ?key=...&token=...)
            for cp in apps::credential_params(&conn.provider) {
                if let Some(value) = creds.get(cp.credential_field).and_then(|v| v.as_str()) {
                    for rule in &mut rules {
                        rule.injections.push(Injection::SetParam {
                            name: cp.param_name.to_string(),
                            value: value.to_string().into(),
                        });
                    }
                }
            }
        }

        let rewrite_host = creds.and_then(|c| apps::rewrite_host(&conn.provider, &c, hostname));

        // Cache with TTL = min(CACHE_TTL, token remaining lifetime).
        // Skip caching if token is already expired — the stale token would cause
        // upstream 401s, and re-resolving gives a chance to refresh.
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock")
            .as_secs() as i64;
        let ttl = match expires_at {
            Some(exp) if exp > now => ((exp - now) as u64).min(CACHE_TTL_SECS),
            Some(_) => 0, // expired — don't cache
            None => CACHE_TTL_SECS,
        };
        if ttl > 0 {
            // Sealed or not at all: the shared cache never holds the plain rules.
            match sealed::seal(&self.crypto, slot, &rules).await {
                Ok(sealed_rules) => {
                    cache
                        .set(
                            slot.key,
                            &CachedAppInjection {
                                sealed_rules,
                                rewrite_host: rewrite_host.clone(),
                                connection_label: conn.label.clone(),
                            },
                            ttl,
                        )
                        .await;
                }
                Err(e) => warn!(
                    connection_id = %conn.id,
                    error = ?e,
                    "app injection not cached: rules did not seal"
                ),
            }
        }

        Ok((rules, rewrite_host, expires_at))
    }
    async fn restricted_credential(
        &self,
        agent: &db::AgentRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Option<RestrictedCredential> {
        // Check 1: the vault's own secrets matching this host. A failed query
        // is logged and contributes nothing: this only picks which guidance
        // an already-uncredentialed request gets. An agent is told about its
        // vault's own only.
        let secrets = db::find_secrets_by_workspace(&self.pool, &agent.workspace_id)
            .await
            .unwrap_or_else(|e| {
                tracing::warn!(error = %e, "restricted_credential: secrets query failed");
                Vec::new()
            });
        if let Some(kind) = restricted_secret_kind(&secrets, hostname) {
            return Some(RestrictedCredential::Secret(kind));
        }

        // Check 2: connected accounts of the host's apps in the agent's
        // workspace or organization. An alias host (login.salesforce.com)
        // counts for its owning provider, so an ungranted agent is sent to the
        // switch, not told to connect.
        let mut providers = apps::providers_for_host(hostname);
        if let Some(alias) = apps::alias_host(hostname) {
            providers.push(alias.provider);
        }
        if providers.is_empty() {
            return None;
        }
        let guidance = db::find_guidance_connections_in_vault(
            &self.pool,
            &agent.workspace_id,
            &agent.organization_id,
            &providers,
        )
        .await;
        match guidance {
            Ok(connections) if connections.is_empty() => None,
            Ok(connections) => Some(RestrictedCredential::AppConnections(inactive_apps(
                &connections,
                selection,
            ))),
            Err(e) => {
                tracing::warn!(error = %e, "restricted_credential: app connections query failed");
                None
            }
        }
    }
    async fn resolve_access_token(
        &self,
        conn: &db::AppConnectionRow,
        json: &str,
        workspace_id: &str,
    ) -> Result<(String, Option<i64>), TokenFailure> {
        let provider = conn.provider.as_str();
        let connection_id = conn.id.as_str();
        let access_limit = conn.access_limit.as_ref();
        let mut creds: serde_json::Value = serde_json::from_str(json).map_err(|e| {
            warn!(provider = %provider, error = %e, "failed to parse access token credentials JSON");
            TokenFailure::Unavailable
        })?;
        // A shared GitHub App connection (built on another connection's
        // installation) stores no signing key: it borrows the source's, so the
        // key lives in exactly one row and removing the source cuts it off.
        // Only the key is taken; installation, repo pin and token stay its own.
        let borrowed_key = creds.get("type").and_then(|v| v.as_str()) == Some("github_app")
            && creds.get("private_key").is_none();
        if borrowed_key {
            let source_key = self.source_github_app_key(conn).await;
            match source_key {
                Some(key) => creds["private_key"] = serde_json::Value::String(key),
                None => {
                    debug!(connection_id = %connection_id, "shared GitHub App connection has no usable source; injecting nothing");
                    return Err(TokenFailure::Unavailable);
                }
            }
        }

        let mut token = creds
            .get("access_token")
            .and_then(|v| v.as_str())
            .map(String::from);

        let mut effective_expires_at = creds.get("expires_at").and_then(|v| v.as_i64());

        // An access limit that asks for a narrowed credential means one must
        // be minted. What the limit names (repositories, folders) is the
        // hook's business, not this file's. Shares its definition with the
        // deferral predicate so the two can never disagree about whether a
        // request needs a freshly minted credential.
        let needs_scoped_token = wants_narrowed_token(access_limit);
        let mut scoped_token_minted = false;
        // Hoisted: the fail-closed check at the end of this function needs it
        // too, and both must read the same key.
        let cred_type = creds
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        // Refresh when the stored token has expired, or whenever scoped access
        // is required (a scoped credential is minted per request and never
        // persisted). The scoped case must NOT depend on `expires_at` being
        // present: a payload without it would otherwise skip the mint entirely
        // and fall back to the broad stored token.
        {
            let expired = effective_expires_at.is_some_and(|exp| exp < crate::refresh::now_secs());
            if expired || needs_scoped_token {
                // Try the hook's narrowed-token mint first, then the shared
                // credential types. WHICH one answered matters: only the scoper
                // can have produced a SCOPED credential. The shared fallback
                // mints the ordinary broad one — treating that as scoped would
                // let a policy the scoper declined (an axis it does not
                // recognize, say) pass the fail-closed check below while
                // nothing enforces it.
                let scoped = context::hooks::request_scope()
                    .mint_narrowed_token(&cred_type, &creds, access_limit)
                    .await;
                let from_scoper = scoped.is_some();
                let refresh_result = match scoped {
                    Some(r) => Some(r),
                    None => apps::try_refresh_credentials(&cred_type, &creds, access_limit).await,
                };
                // The ciphertext the mint read: both the persist and the
                // refusal flag below only land while the row still holds it.
                let stored = conn.credentials.as_deref();

                if let Some(result) = refresh_result {
                    match result {
                        Ok((new_token, new_expires_at)) => {
                            debug!(provider = %provider, %cred_type, "refreshed credential");
                            token = Some(new_token.clone());
                            effective_expires_at = Some(new_expires_at);

                            if needs_scoped_token {
                                scoped_token_minted = from_scoper;
                                debug!(provider = %provider, "scoped token generated, skipping persist");
                            } else if let Some(stored) = stored {
                                creds["access_token"] = serde_json::Value::String(new_token);
                                creds["expires_at"] = serde_json::json!(new_expires_at);
                                // A borrowed signing key (shared GitHub App
                                // connection) must never be written into this
                                // row: the key lives only in its source.
                                let mut to_store = creds.clone();
                                if borrowed_key {
                                    if let Some(obj) = to_store.as_object_mut() {
                                        obj.remove("private_key");
                                    }
                                }
                                // No single-use token is spent here (these types
                                // re-mint from a long-lived key), so there is no
                                // lock. The write still yields to a newer stored row.
                                crate::refresh::persist(
                                    &self.crypto,
                                    &self.pool,
                                    &conn.owner_org_id,
                                    connection_id,
                                    provider,
                                    stored,
                                    &to_store,
                                )
                                .await;
                            }
                        }
                        // The provider refused the key itself (installation
                        // gone, key deleted, secret rotated): flag the row so
                        // the dashboard and the agent's card say "reconnect",
                        // and answer before any approval hold.
                        Err(e) => match (reconnect_refusal(&e, from_scoper), stored) {
                            (Some(revoked), Some(stored)) => {
                                if crate::refresh::flag_revoked_key(
                                    &self.pool,
                                    connection_id,
                                    provider,
                                    stored,
                                    revoked,
                                )
                                .await
                                {
                                    return Err(TokenFailure::NeedsReconnect);
                                }
                            }
                            _ => {
                                debug!(provider = %provider, %cred_type, error = ?e, "credential refresh failed");
                            }
                        },
                    }
                } else if let (true, Some(config), true) = (
                    expired,
                    apps::refresh_config(provider),
                    creds
                        .get("refresh_token")
                        .and_then(|v| v.as_str())
                        .is_some(),
                ) {
                    // Authorized user / default: spend the OAuth refresh_token,
                    // only on a real expiry. A scope requirement alone mints
                    // nothing on this path, so it must not spend the token.
                    // The serialized spend re-reads the row and may find that
                    // another instance already refreshed.
                    match crate::refresh::refresh_oauth_token(
                        self,
                        crate::refresh::OAuthRefresh {
                            connection_id,
                            provider,
                            workspace_id,
                            config,
                            rejected: None,
                        },
                    )
                    .await
                    {
                        crate::refresh::RefreshOutcome::Token {
                            access_token,
                            expires_at,
                        } => {
                            debug!(provider = %provider, "refreshed expired token");
                            token = Some(access_token);
                            effective_expires_at = expires_at;
                        }
                        crate::refresh::RefreshOutcome::Revoked => {
                            debug!(provider = %provider, connection_id = %connection_id, "connection no longer connected; injecting nothing");
                            return Err(TokenFailure::Unavailable);
                        }
                        // The provider refused the refresh token: the expired
                        // token must not be forwarded, and only the user can
                        // fix it. Answered before any approval hold.
                        crate::refresh::RefreshOutcome::NeedsReconnect => {
                            return Err(TokenFailure::NeedsReconnect);
                        }
                        crate::refresh::RefreshOutcome::Unavailable => {}
                    }
                }
            }
        }

        // A restrictive session policy must NEVER be satisfied with the stored,
        // unscoped credential — but only where the credential itself is how the
        // scope is enforced. For a TOKEN-SCOPED provider every failure above
        // merely logs and falls through (a refusal to mint, an errored refresh,
        // credentials with no `expires_at` so no mint was attempted), and
        // returning the broad token would hand the agent exactly the access the
        // policy exists to withhold — so inject nothing instead.
        //
        // Providers enforced at REQUEST level (Dropbox's folder guard) are the
        // opposite case: the plain stored token IS the correct credential and
        // the guard restricts each call. Withholding it there would not tighten
        // anything, it would break the access limit altogether.
        //
        // So the question is not "is this provider token-scoped?" but "is there
        // ANY path that will enforce this scope?" — a provider with neither a
        // scoped mint nor a request guard can enforce nothing, and handing it
        // the broad credential would leave the restriction silently dead.
        if needs_scoped_token
            && !scoped_token_minted
            && !context::hooks::request_scope().checks_each_request(provider)
        {
            warn!(
                provider = %provider,
                connection_id = %connection_id,
                "scoped credential required but not minted; withholding the credential"
            );
            return Err(TokenFailure::Unavailable);
        }

        token
            .map(|t| (t, effective_expires_at))
            .ok_or(TokenFailure::Unavailable)
    }
    async fn source_github_app_key(&self, conn: &db::AppConnectionRow) -> Option<String> {
        // A connection borrows only from a source in the same vault.
        let found = db::find_source_connection_credentials_in_vault(&self.pool, &conn.id).await;
        // The fence answers the source's own id and organization, so the key
        // opens for the source row, never for the borrowing one.
        let (source_id, source_org, encrypted) = found
            .map_err(|e| warn!(error = %e, "failed to query source connection"))
            .ok()
            .flatten()?;
        let owner = owners::APP_CONNECTION_CREDENTIALS.owner(&source_org, &source_id);
        let json = self
            .crypto
            .decrypt(&encrypted, &owner)
            .await
            .map_err(|e| warn!(error = ?e, "source connection decrypt failed"))
            .ok()?;
        let source: serde_json::Value = serde_json::from_str(json.expose()).ok()?;
        if source.get("type").and_then(|v| v.as_str()) != Some("github_app") {
            return None;
        }
        source
            .get("private_key")
            .and_then(|v| v.as_str())
            .map(String::from)
    }
    /// Resolve BYOC client credentials for refreshing a connection.
    ///
    /// Prefers the config that *minted* the connection (the provenance link):
    /// its refresh token is bound to that OAuth client, so refresh must reuse it
    /// even when the tier order below would now pick a different row (e.g. an
    /// org-minted connection whose workspace later added its own config). Falls
    /// back to the workspace's own AppConfig row, then the organization-level row
    /// (EE editions only), for connections with no link (env-minted, no-config
    /// methods, or pre-dating the link) *and* for a link that resolves but
    /// yields no usable pair (config disabled, wrong provider, or missing
    /// clientId/clientSecret). The org tier is consulted whenever the workspace
    /// tier yields no usable pair — row absent OR present but missing
    /// clientId/clientSecret — the same completeness semantics as the Node
    /// resolver's workspace → org chain. Returns
    /// `Some((client_id, client_secret))` when a usable pair exists.
    async fn resolve_byoc_credentials(
        &self,
        workspace_id: &str,
        provider: &str,
        connection_id: &str,
    ) -> Option<(String, String)> {
        // Most specific first: a legacy per-app row, then the vendor group row
        // ("google") that serves every Google app.
        let keys = apps::config_keys_for(provider);
        let linked_row = db::find_app_config_by_connection(&self.pool, connection_id, &keys)
            .await
            .map_err(|e| warn!(error = %e, "failed to query linked BYOC app config"))
            .ok()
            .flatten();
        if let Some(row) = linked_row {
            if let Some(pair) = self.extract_byoc_pair(row).await {
                return Some(pair);
            }
            debug!(
                connection_id = %connection_id,
                provider = %provider,
                "linked app config yielded no usable BYOC pair; falling back to workspace/org chain"
            );
        }

        let workspace_row = db::find_app_config(&self.pool, workspace_id, &keys)
            .await
            .map_err(|e| warn!(error = %e, "failed to query BYOC app config"))
            .ok()
            .flatten();
        if let Some(row) = workspace_row {
            if let Some(pair) = self.extract_byoc_pair(row).await {
                return Some(pair);
            }
        }

        let org_row = self.find_org_app_config(workspace_id, provider).await?;
        self.extract_byoc_pair(org_row).await
    }
    /// Extract a usable `(client_id, client_secret)` pair from an AppConfig row.
    async fn extract_byoc_pair(&self, config: db::AppConfigRow) -> Option<(String, String)> {
        // clientId is in settings (plain JSON)
        let client_id = config
            .settings
            .as_ref()
            .and_then(|s| s.get("clientId"))
            .and_then(|v| v.as_str())
            .map(String::from)?;

        // clientSecret is in credentials (encrypted)
        let encrypted = config.credentials.as_deref()?;
        let owner = owners::APP_CONFIG_CREDENTIALS.owner(&config.owner_org_id, &config.id);
        let decrypted = self
            .crypto
            .decrypt(encrypted, &owner)
            .await
            .map_err(|e| warn!(error = %e, "failed to decrypt BYOC credentials"))
            .ok()?;
        let secrets: serde_json::Value = serde_json::from_str(decrypted.expose())
            .map_err(|e| warn!(error = %e, "failed to parse BYOC credentials JSON"))
            .ok()?;
        let client_secret = secrets
            .get("clientSecret")
            .and_then(|v| v.as_str())
            .map(String::from)?;

        Some((client_id, client_secret))
    }
    /// Org-level BYOC fallback: the app config of the workspace's organization.
    /// Org-level app configs are created only through the EE org surface, so on
    /// an OSS deployment there are no org rows and this degrades to `None`.
    async fn find_org_app_config(
        &self,
        workspace_id: &str,
        provider: &str,
    ) -> Option<db::AppConfigRow> {
        // Stays for an agent on its vault's profile: this is
        // the organization's own OAuth client, an app setting,
        // not a credential. It only refreshes a connection the agent already
        // reaches, and is looked up by that connection's own vault, so it is
        // always the same organization.
        let organization_id = db::find_organization_id_by_workspace(&self.pool, workspace_id)
            .await
            .map_err(|e| warn!(error = %e, "failed to resolve org for BYOC fallback"))
            .ok()
            .flatten()?;
        db::find_app_config_by_org(
            &self.pool,
            &organization_id,
            &apps::config_keys_for(provider),
        )
        .await
        .map_err(|e| warn!(error = %e, "failed to query org BYOC app config"))
        .ok()
        .flatten()
    }
}

// ── Error helpers ──────────────────────────────────────────────────────

fn db_err(e: anyhow::Error) -> ConnectError {
    ConnectError::Internal(format!("db error: {e:#}"))
}

// ── Cached resolution ───────────────────────────────────────────────────

/// Resolve with caching. Checks the generic `CacheStore` first, then
/// queries the DB if needed. The cache key is [`connect_cache_key`]
/// (`connect:v10:{org}:{workspace}:{agent_id}:{hostname}`), so cache
/// invalidation can target all entries for a workspace by prefix.
pub async fn resolve(
    agent_token: &str,
    hostname: &str,
    policy_engine: &PolicyEngine,
    cache: &dyn CacheStore,
) -> Result<ConnectResponse, ConnectError> {
    // Look up the agent first: its ids make the cache key. The token is
    // never part of it. This runs on every call, so the credential itself
    // is checked at the door each time: a cache hit never stands in for it.
    let agent = policy_engine.find_agent(agent_token).await?;

    let subject = connect_cache_subject(agent_token).ok_or(ConnectError::InvalidToken)?;
    let cache_key = connect_cache_key(
        &agent.organization_id,
        &agent.workspace_id,
        &subject,
        hostname,
    );
    let slot = sealed::CacheSlot {
        organization_id: &agent.organization_id,
        key: &cache_key,
    };

    match load_connect(
        &policy_engine.crypto,
        cache,
        slot,
        agent_token,
        credentials::now_ms(),
    )
    .await
    {
        Loaded::Hit(response) => {
            debug!(host = %hostname, intercept = response.intercept, "resolve: cache hit");
            return Ok(*response);
        }
        Loaded::Expired => return Err(expired_on_hit(&agent.id)),
        Loaded::Miss => {}
    }

    debug!(host = %hostname, "resolve: cache miss, querying DB");

    // Query the database (agent already resolved, avoids re-querying)
    let response = policy_engine.resolve_uncached(&agent, hostname).await?;

    if let Some(bound) = Bound::of(&agent) {
        store_connect(&policy_engine.crypto, cache, slot, &bound, &response).await;
    }

    Ok(response)
}

/// A credential's cache entry said it has stopped. Refused like an unknown
/// token. The log names the agent, never the token.
fn expired_on_hit(agent_id: &str) -> ConnectError {
    warn!(
        agent_id = %agent_id,
        "connect refused: agent credential expired (cache hit)"
    );
    ConnectError::InvalidToken
}

/// Resolve with caching, using a known `workspace_id` to skip the agent DB
/// query on cache hits. Designed for per-request resolution inside MITM
/// tunnels where the agent identity is already known from CONNECT time.
///
/// On cache hit: zero DB queries (just a cache lookup).
/// On cache miss: falls back to full resolution (agent query + DB).
pub async fn resolve_from_cache(
    agent: CachedAgent<'_>,
    hostname: &str,
    policy_engine: &PolicyEngine,
    cache: &dyn CacheStore,
) -> Result<ConnectResponse, ConnectError> {
    let subject = connect_cache_subject(agent.token).ok_or(ConnectError::InvalidToken)?;
    let cache_key = connect_cache_key(
        agent.organization_id,
        agent.workspace_id,
        &subject,
        hostname,
    );
    let slot = sealed::CacheSlot {
        organization_id: agent.organization_id,
        key: &cache_key,
    };

    match load_connect(
        &policy_engine.crypto,
        cache,
        slot,
        agent.token,
        credentials::now_ms(),
    )
    .await
    {
        Loaded::Hit(response) => return Ok(*response),
        Loaded::Expired => return Err(expired_on_hit(agent.agent_id)),
        Loaded::Miss => {}
    }

    debug!(host = %hostname, "resolve_from_cache: cache miss, querying DB");

    let row = policy_engine.find_agent(agent.token).await?;
    let response = policy_engine.resolve_uncached(&row, hostname).await?;
    // The token resolved to this agent at CONNECT time. A row that now names
    // another one (the token was reissued) must not fill this agent's key.
    if let Some(bound) = Bound::of(&row).filter(|_| row.id == agent.agent_id) {
        store_connect(&policy_engine.crypto, cache, slot, &bound, &response).await;
    }

    Ok(response)
}

/// The agent a session already resolved at CONNECT time: the ids that make
/// its cache key, and the token to resolve again on a miss. Named fields, so
/// two `&str` ids can never be swapped by position.
#[derive(Clone, Copy)]
pub struct CachedAgent<'a> {
    pub organization_id: &'a str,
    pub workspace_id: &'a str,
    pub agent_id: &'a str,
    pub token: &'a str,
}

impl std::fmt::Debug for CachedAgent<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CachedAgent")
            .field("organization_id", &self.organization_id)
            .field("workspace_id", &self.workspace_id)
            .field("agent_id", &self.agent_id)
            .field("token", &"<redacted>")
            .finish()
    }
}

// ── Connection narrowing ─────────────────────────────────────────────────

/// Narrow app connections to those whose provider serves THIS request path,
/// but only on shared, path-scoped hosts (e.g. `www.googleapis.com`, where
/// Gmail, Calendar and Drive coexist by path prefix).
///
/// Without this, two connections of a single provider (e.g. two Gmail accounts)
/// make *every* path on the shared host ambiguous — including Calendar/Drive
/// requests that are unambiguous by path — forcing an `x-onecli-connection-id`
/// header on requests that need none. Dedicated hosts (`gmail.googleapis.com`,
/// no path prefix) are not path-scoped, so the full set is returned unchanged.
///
/// Returns the full set (borrowed) when there is no request path, the host is
/// not path-scoped, or no connection serves the path — preserving prior
/// behavior in every case except the shared-host mismatch this fixes.
fn narrow_connections_by_path<'a>(
    connections: &'a [db::AppConnectionRow],
    hostname: &str,
    request_path: Option<&str>,
) -> Cow<'a, [db::AppConnectionRow]> {
    // Narrowing can only change the outcome with at least two connections to
    // disambiguate; skip the work — and the clone — for the common 0/1 case.
    if connections.len() <= 1 {
        return Cow::Borrowed(connections);
    }
    let Some(path) = request_path else {
        return Cow::Borrowed(connections);
    };
    if !apps::host_has_path_scoped_providers(hostname) {
        return Cow::Borrowed(connections);
    }
    let narrowed: Vec<db::AppConnectionRow> = connections
        .iter()
        .filter(|c| apps::provider_matches_host_and_path(&c.provider, hostname, path))
        .cloned()
        .collect();
    if narrowed.is_empty() {
        Cow::Borrowed(connections)
    } else {
        Cow::Owned(narrowed)
    }
}

/// True when `provider` serves this request's host+path. Winner metadata
/// (access limit, finalizer, body transform, host rewrite, label) is
/// adopted only from a serving connection; injection rules need no such
/// gate — they self-select via `path_pattern` at apply time. A missing
/// request path is conservatively non-serving.
fn provider_serves_request(provider: &str, hostname: &str, request_path: Option<&str>) -> bool {
    request_path
        .map(|p| apps::provider_matches_host_and_path(provider, hostname, p))
        .unwrap_or(false)
}

/// Test-only: seed the `app_injection:` cache entry exactly the way
/// `resolve_connection_injections` writes it (struct-typed, so shape drift
/// breaks tests loudly instead of deserializing via defaults).
#[cfg(test)]
#[expect(clippy::too_many_arguments)]
pub async fn seed_app_injection_cache(
    cache: &Arc<dyn CacheStore>,
    organization_id: &str,
    workspace_id: &str,
    conn: &db::AppConnectionRow,
    hostname: &str,
    rules: Vec<InjectionRule>,
    rewrite_host: Option<&str>,
    connection_label: Option<&str>,
) {
    let key = injection_cache_key(organization_id, workspace_id, conn, hostname);
    let sealed_rules = sealed::seal(
        &PolicyEngine::test_stub().crypto,
        sealed::CacheSlot {
            organization_id,
            key: &key,
        },
        &rules,
    )
    .await
    .expect("seal");
    let entry = CachedAppInjection {
        sealed_rules,
        rewrite_host: rewrite_host.map(str::to_string),
        connection_label: connection_label.map(str::to_string),
    };
    cache.set(&key, &entry, 60).await;
}

// ── Host matching ───────────────────────────────────────────────────────

/// The verdict of the per-tenant host gate for one connection on one request.
#[derive(Debug, PartialEq, Eq)]
enum HostGate {
    /// Not a host-gated rule, or the request host equals the bound host:
    /// injection may proceed.
    Pass,
    /// A host-gated rule whose bound host is NOT the request host (or is
    /// missing altogether — fail-closed). `bound_host` is the normalized host
    /// the credential is bound to, `None` when the connection stores none.
    Mismatch { bound_host: Option<String> },
}

/// Host-mismatch choices for a request to a non-injecting alias host: one per
/// connection of the owning provider, each annotated with the host it is
/// bound to. The bound host is read from the connection's non-secret
/// `metadata.bound_host` (one key for every host-bound provider) and vouched
/// for only when it sits inside the provider's own injecting zone (the same
/// rule `credential_host_gate` applies), so a malformed value is reported
/// as "no bound host" (reconnect) rather than handed to the agent as a
/// destination. `None` when there is nothing to report.
pub fn alias_host_choices(rows: &[db::AppConnectionRow]) -> Option<Vec<ConnectionChoice>> {
    if rows.is_empty() {
        return None;
    }
    Some(
        rows.iter()
            .map(|row| {
                let bound = row
                    .metadata
                    .as_ref()
                    .and_then(|m| m.get(apps::BOUND_HOST_METADATA_KEY))
                    .and_then(|v| v.as_str())
                    .map(apps::normalize_host)
                    .filter(|h| vouched_bound_host(&row.provider, h));
                ConnectionChoice::from_row(row).with_host(bound)
            })
            .collect(),
    )
}

/// Whether a stored bound host may be echoed to the agent as "go here": a
/// bare hostname inside `provider`'s own injecting zone. A typo'd, foreign,
/// or URL-shaped value is never handed out as a destination.
fn vouched_bound_host(provider: &str, host: &str) -> bool {
    apps::is_bare_hostname(host) && apps::providers_for_host(host).contains(&provider)
}

/// Evaluate the host gate for `provider` on `hostname`.
///
/// For rules with `credential_host_field` (e.g. JFrog's `*.jfrog.io`),
/// injection is allowed ONLY when the request host equals the stored host.
/// Rules without `credential_host_field` always pass (no check needed).
///
/// The comparison is on the FULL normalized host — never a single DNS label —
/// so `mycompany.jfrog.io` does not match `evil.jfrog.io`. A missing or empty
/// stored host fails closed: the gate refuses AND reports no bound host, so
/// the agent is told to reconnect rather than handed a guess.
fn credential_host_gate(
    provider: &str,
    creds: Option<&serde_json::Value>,
    hostname: &str,
) -> HostGate {
    let Some(field) = apps::credential_host_field(provider, hostname) else {
        return HostGate::Pass; // not a host-gated rule — injection always allowed
    };
    let stored = creds
        .and_then(|c| c.get(field))
        .and_then(|v| v.as_str())
        .map(apps::normalize_host)
        .filter(|s| !s.is_empty());
    match stored {
        Some(bound) if bound == apps::normalize_host(hostname) => HostGate::Pass,
        // The bound host is echoed back to the agent as "re-send to THIS
        // host". It was typed by a user at connect time and only normalized,
        // so vouch for it ONLY when it sits inside the provider's own host
        // zone (the same suffix rule that gates it): a malformed or foreign
        // value still refuses injection, but is reported as "no bound host"
        // (reconnect) rather than handed to the agent as a destination.
        Some(bound) if vouched_bound_host(provider, &bound) => HostGate::Mismatch {
            bound_host: Some(bound),
        },
        _ => HostGate::Mismatch { bound_host: None },
    }
}

/// `true` when the gate refuses injection — the predicate form of
/// [`credential_host_gate`], kept for the tenant-isolation tests whose
/// question is only "does the token stay put?".
#[cfg(test)]
fn credential_host_mismatch(
    provider: &str,
    creds: Option<&serde_json::Value>,
    hostname: &str,
) -> bool {
    matches!(
        credential_host_gate(provider, creds, hostname),
        HostGate::Mismatch { .. }
    )
}

// ── Tests ───────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    /// The cached entry keeps the key the previous version stored, so a
    /// restricted workspace stays restricted across a rolling deploy. A
    /// renamed key would read as the default, every app.
    #[test]
    fn a_cached_entry_keeps_its_reachable_apps_across_versions() {
        const STORED_KEY: &str = "available_apps";
        // A whole entry as the previous version wrote it: every field, with
        // the app set under its stored key.
        let mut legacy = serde_json::to_value(super::ConnectResponse::default()).expect("base");
        let obj = legacy.as_object_mut().expect("object");
        obj.remove("reachable_apps");
        obj.insert(
            STORED_KEY.into(),
            serde_json::json!({"restricted": true, "providers": ["github"]}),
        );
        let resp: super::ConnectResponse = serde_json::from_value(legacy).expect("legacy entry");
        assert!(resp.reachable_apps.restricted, "the restriction survives");
        assert_eq!(resp.reachable_apps.providers, ["github"]);

        let written = serde_json::to_value(&resp).expect("serialize");
        assert_eq!(
            written[STORED_KEY]["restricted"],
            serde_json::json!(true),
            "written under the stored key"
        );
        assert!(
            written.get("reachable_apps").is_none(),
            "never the new name"
        );
    }
    #[test]
    fn the_credential_header_is_set_only_when_a_secret_was_skipped() {
        let mut skipped = hyper::Response::new(());
        super::mark_credential_unavailable(&mut skipped, true);
        let values: Vec<_> = skipped
            .headers()
            .get_all(super::CREDENTIAL_HEADER)
            .iter()
            .collect();
        assert_eq!(values, ["unavailable"], "one fixed value, nothing else");

        let mut fine = hyper::Response::new(());
        super::mark_credential_unavailable(&mut fine, false);
        assert!(fine.headers().get(super::CREDENTIAL_HEADER).is_none());
    }

    /// A cache entry written before the flag existed reads as "nothing
    /// skipped", the answer that version gave, never a parse failure.
    #[test]
    fn an_old_connect_response_reads_as_nothing_skipped() {
        let resp: super::ConnectResponse =
            serde_json::from_value(serde_json::json!({ "intercept": true })).expect("parses");
        assert!(!resp.credential_skipped);
    }

    #[test]
    fn connections_header_survives_non_ascii_labels() {
        let choice = super::ConnectionChoice {
            id: "sec-1".into(),
            label: Some("Clé prod 🔑".into()),
            provider: "custom".into(),
            display_name: None,
            host: None,
        };
        let mut resp = hyper::Response::new(());
        super::inject_connections_header(&mut resp, &[], &[choice]);
        let raw = resp
            .headers()
            .get(super::CONNECTIONS_HEADER)
            .expect("header present")
            .to_str()
            .expect("ascii header");
        assert!(raw.is_ascii());
        let parsed: serde_json::Value = serde_json::from_str(raw).expect("valid json");
        assert_eq!(parsed[0]["label"], "Clé prod 🔑");
        assert_eq!(parsed[0]["id"], "sec-1");
    }

    use super::*;
    async fn new_store() -> std::sync::Arc<dyn cache::CacheStore> {
        cache::in_memory()
    }

    // ── Injection pool ───────────────────────────────────────────────
    // The v2 selection is the WHOLE story for the ORG/WORKSPACE tiers: the old
    // per-agent grant tables are unread and there is no all-mode merge, so
    // there is nothing left to fall back to. The load-bearing property is
    // that an agent with nothing selected draws NOTHING from those tiers.
    // Anything else would hand a deliberately restricted agent every
    // credential in the workspace and org.

    fn selection_with_secret(id: &str) -> db::InjectSelection {
        db::InjectSelection {
            secret_ids: std::collections::HashSet::from([id.to_string()]),
            ..Default::default()
        }
    }

    fn selection_with_connection(id: &str) -> db::InjectSelection {
        db::InjectSelection {
            connections: std::collections::HashMap::from([(id.to_string(), None)]),
            ..Default::default()
        }
    }

    #[test]
    fn agent_without_a_selection_injects_nothing() {
        let empty = db::InjectSelection::default();
        assert_eq!(
            secret_pool(&empty),
            InjectionPool::Empty,
            "no secret selection injects nothing from the org/workspace tiers"
        );
        assert_eq!(
            connection_pool(&empty),
            InjectionPool::Empty,
            "no connection selection injects no app connections"
        );
    }

    #[test]
    fn agent_with_a_selection_draws_the_narrowed_pool() {
        assert_eq!(
            secret_pool(&selection_with_secret("sec-1")),
            InjectionPool::RuleSelected
        );
        assert_eq!(
            secret_pool(&db::InjectSelection {
                secret_scopes: vec!["workspace".to_string()],
                ..Default::default()
            }),
            InjectionPool::RuleSelected,
            "a whole-level secret target selects too, not just named ids"
        );
        assert_eq!(
            connection_pool(&selection_with_connection("conn-1")),
            InjectionPool::RuleSelected
        );
        assert_eq!(
            connection_pool(&db::InjectSelection {
                app_scopes: vec![("github".to_string(), "workspace".to_string())],
                ..Default::default()
            }),
            InjectionPool::RuleSelected,
            "a provider+level app target selects too"
        );
    }

    #[tokio::test]
    async fn cache_hit_returns_cached_response() {
        let store = new_store().await;
        let response = ConnectResponse {
            intercept: true,
            injection_rules: vec![],
            app_connections: vec![],
            workspace_id: None,
            organization_id: None,
            agent_id: None,
            agent_name: None,
            agent_identifier: None,
            access_restricted: None,
            credential_unavailable: None,
            credential_unavailable_vault: None,
            credential_skipped: false,
            plan: "pro".to_string(),
            policy_rules_v2: db::PolicyV2Rules::default(),
            reachable_apps: db::ReachableApps::default(),
            alias_connections: Vec::new(),
        };

        store
            .set(
                "connect:v10:acc_123:ws_1:agent_1:api.anthropic.com",
                &response,
                60,
            )
            .await;

        let cached: Option<ConnectResponse> = store
            .get("connect:v10:acc_123:ws_1:agent_1:api.anthropic.com")
            .await;
        assert_eq!(cached, Some(response));
    }

    #[tokio::test]
    async fn cache_miss_returns_none() {
        let store = new_store().await;
        let cached: Option<ConnectResponse> = store.get("connect:missing:host").await;
        assert!(cached.is_none());
    }

    // ── resolve_from_cache ────────────────────────────────────────────

    #[tokio::test]
    async fn resolve_from_cache_hits_with_correct_key() {
        let store = new_store().await;
        let response = ConnectResponse {
            intercept: true,
            injection_rules: vec![InjectionRule {
                path_pattern: "*".to_string(),
                injections: vec![],
                secret: None,
                item: None,
                allow_plain_http: false,
            }],
            app_connections: vec![],
            workspace_id: Some("proj_1".to_string()),
            organization_id: Some("org_1".to_string()),
            agent_id: Some("agent_1".to_string()),
            agent_name: Some("Test".to_string()),
            agent_identifier: None,
            access_restricted: None,
            credential_unavailable: None,
            credential_unavailable_vault: None,
            credential_skipped: false,
            plan: "pro".to_string(),
            policy_rules_v2: db::PolicyV2Rules::default(),
            reachable_apps: db::ReachableApps::default(),
            alias_connections: Vec::new(),
        };

        // Pre-populate the cache under the key resolve() writes.
        let key = connect_cache_key("org_1", "proj_1", "cred.aaaaaaaaaaaa", "api.example.com");
        seed_connect_cache(store.as_ref(), "org_1", &key, CRED_A, &response).await;

        // A hit never reaches the stub engine, so a wrong key would fail here.
        let engine = PolicyEngine::test_stub();
        let hit = resolve_from_cache(
            CachedAgent {
                organization_id: "org_1",
                workspace_id: "proj_1",
                agent_id: "agent_1",
                token: CRED_A,
            },
            "api.example.com",
            &engine,
            store.as_ref(),
        )
        .await
        .expect("cache hit");
        assert_eq!(hit.injection_rules.len(), 1);
    }

    /// A rotated token never reads the entry its successor refilled, even
    /// under the same key: the entry checks the credential's id. The miss falls through
    /// to the database (here the stub's unreachable pool, so an error), never
    /// to the cached credentials.
    #[tokio::test]
    async fn a_rotated_token_misses_the_cache() {
        let store = new_store().await;
        let key = connect_cache_key("org_1", "ws_1", "cred.aaaaaaaaaaaa", "api.example.com");
        let response = ConnectResponse {
            intercept: true,
            agent_id: Some("agent_1".to_string()),
            ..Default::default()
        };
        seed_connect_cache(store.as_ref(), "org_1", &key, CRED_A, &response).await;
        let engine = PolicyEngine::test_stub();
        let agent = |token| CachedAgent {
            organization_id: "org_1",
            workspace_id: "ws_1",
            agent_id: "agent_1",
            token,
        };
        // Positive control: the token the entry was resolved for hits.
        let hit = resolve_from_cache(agent(CRED_A), "api.example.com", &engine, store.as_ref())
            .await
            .expect("hit");
        assert!(hit.intercept);
        // The old token misses, and never sees the cached response.
        let old = resolve_from_cache(
            agent(CRED_A_REISSUED),
            "api.example.com",
            &engine,
            store.as_ref(),
        )
        .await;
        assert!(old.is_err(), "another credential must re-resolve, not hit");
        // The entry records a digest, never the token.
        let raw = store.get_raw(&key).await.expect("entry");
        assert!(!raw.contains(CRED_A), "{raw}");
    }

    /// An entry cached by a build from before connection rows carried their
    /// owner organization has no `owner_org_id`. It must read as a miss and
    /// resolve again, never as a hit with an empty organization: an empty
    /// organization makes no valid owner, so the connection's credentials
    /// would not open and the request would go out without them. The field
    /// has no serde default on purpose. This is why the cache version did
    /// not need a raise for it.
    #[tokio::test]
    async fn an_entry_without_the_owner_organization_misses_the_cache() {
        let store = new_store().await;
        let key = connect_cache_key("org_1", "ws_1", "cred.aaaaaaaaaaaa", "api.example.com");
        let response = ConnectResponse {
            intercept: true,
            agent_id: Some("agent_1".to_string()),
            app_connections: vec![db::AppConnectionRow {
                id: "c1".into(),
                provider: "resend".into(),
                scope: "workspace".into(),
                owner_org_id: "org_1".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        seed_connect_cache(store.as_ref(), "org_1", &key, CRED_A, &response).await;
        let engine = PolicyEngine::test_stub();
        let agent = CachedAgent {
            organization_id: "org_1",
            workspace_id: "ws_1",
            agent_id: "agent_1",
            token: CRED_A,
        };
        // Positive control: the entry as this build writes it hits.
        let hit = resolve_from_cache(agent, "api.example.com", &engine, store.as_ref())
            .await
            .expect("hit");
        assert_eq!(hit.app_connections[0].owner_org_id, "org_1");

        // The same entry as the older build wrote it: no owner organization.
        let raw = store.get_raw(&key).await.expect("entry");
        let mut entry: serde_json::Value = serde_json::from_str(&raw).expect("json");
        let removed = entry["response"]["app_connections"][0]
            .as_object_mut()
            .expect("connection")
            .remove("owner_org_id");
        assert!(removed.is_some(), "the entry must have carried the field");
        store.set_raw(&key, &entry.to_string(), 60).await;
        let old = resolve_from_cache(agent, "api.example.com", &engine, store.as_ref()).await;
        assert!(old.is_err(), "an entry with no owner must re-resolve");
    }

    /// The deleted-agent twin: deleting an agent flushes its vault's connect
    /// prefix, and that prefix covers the agent's entry, so the same token
    /// re-resolves (and the database, which has no row, refuses it). Never
    /// a hit on the cached credentials of an agent that is gone.
    #[tokio::test]
    async fn a_deleted_agent_misses_the_cache() {
        let store = new_store().await;
        let key = connect_cache_key("org_1", "ws_1", "cred.aaaaaaaaaaaa", "api.example.com");
        assert!(key.starts_with(&connect_cache_prefix("org_1", "ws_1")));
        let response = ConnectResponse {
            intercept: true,
            agent_id: Some("agent_1".to_string()),
            ..Default::default()
        };
        seed_connect_cache(store.as_ref(), "org_1", &key, CRED_A, &response).await;
        let engine = PolicyEngine::test_stub();
        let agent = CachedAgent {
            organization_id: "org_1",
            workspace_id: "ws_1",
            agent_id: "agent_1",
            token: CRED_A,
        };
        // Positive control: before the delete, the entry hits.
        let hit = resolve_from_cache(agent, "api.example.com", &engine, store.as_ref())
            .await
            .expect("hit");
        assert!(hit.intercept);
        // The delete's flush, then the same token misses.
        store
            .del_by_prefix(&connect_cache_prefix("org_1", "ws_1"))
            .await;
        let after = resolve_from_cache(agent, "api.example.com", &engine, store.as_ref()).await;
        assert!(after.is_err(), "a deleted agent must re-resolve, not hit");
    }

    /// A vault-only connection's injection key carries `:pool=vault` before
    /// the session policy, a no-row one is byte for byte the old key, and
    /// both sit under the same connection prefix, so the per-connection and
    /// per-vault flushes drop both.
    #[test]
    fn the_injection_key_splits_the_pools_under_one_prefix() {
        let mut conn = conn("c1", "github");
        let legacy = injection_cache_key("org_1", "ws_1", &conn, "api.github.com");
        assert_eq!(legacy, "app_injection:v5:org_1:ws_1:c1:api.github.com");
        conn.vault_only = true;
        let vault = injection_cache_key("org_1", "ws_1", &conn, "api.github.com");
        assert_eq!(
            vault,
            "app_injection:v5:org_1:ws_1:c1:api.github.com:pool=vault"
        );
        for key in [&legacy, &vault] {
            assert!(key.starts_with(&connection_injection_cache_prefix("org_1", "ws_1", "c1")));
            assert!(key.starts_with(&injection_cache_prefix("org_1", "ws_1")));
        }
        // The session-policy half: `deferred_injection_tests`.
    }

    /// The connect key names the agent by id. The token appears nowhere in
    /// it, and the namespace carries its version.
    #[test]
    fn connect_cache_key_holds_ids_only() {
        let key = connect_cache_key("org_1", "ws_1", "agent_1", "api.example.com");
        assert_eq!(key, "connect:v10:org_1:ws_1:agent_1:api.example.com");
        assert!(key.starts_with(&connect_cache_prefix("org_1", "ws_1")));
        assert!(injection_cache_prefix("org_1", "ws_1").starts_with("app_injection:v5:"));
    }

    /// No serialized shared-cache entry holds a plain value: every cached
    /// type is built with a known secret, written exactly as the cache writes
    /// it, and the bytes are searched for the secret.
    #[tokio::test]
    async fn no_cached_entry_holds_a_plain_value() {
        const KNOWN: &str = "sk-known-plain-value-e2e";
        let store = new_store().await;
        let rules = vec![InjectionRule {
            path_pattern: "*".to_string(),
            injections: vec![
                Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: format!("Bearer {KNOWN}").into(),
                },
                Injection::SetParam {
                    name: "key".to_string(),
                    value: KNOWN.into(),
                },
            ],
            secret: None,
            item: None,
            allow_plain_http: false,
        }];
        let response = ConnectResponse {
            intercept: true,
            injection_rules: rules.clone(),
            workspace_id: Some("ws_1".to_string()),
            organization_id: Some("org_1".to_string()),
            agent_id: Some("agent_1".to_string()),
            ..Default::default()
        };
        let connect_key =
            connect_cache_key("org_1", "ws_1", "cred.aaaaaaaaaaaa", "api.example.com");
        seed_connect_cache(store.as_ref(), "org_1", &connect_key, CRED_A, &response).await;
        let conn = conn("c1", "github");
        seed_app_injection_cache(
            &store,
            "org_1",
            "ws_1",
            &conn,
            "api.github.com",
            rules,
            None,
            None,
        )
        .await;
        let app_key = injection_cache_key("org_1", "ws_1", &conn, "api.github.com");

        for key in [&connect_key, &app_key] {
            let raw = store.get_raw(key).await.expect("entry written");
            assert!(!raw.contains(KNOWN), "{key} holds the plain value: {raw}");
            assert!(
                !raw.contains("authorization"),
                "{key} holds a plain rule: {raw}"
            );
        }
        // And the entry still reads back whole.
        let engine = PolicyEngine::test_stub();
        let Loaded::Hit(back) = load_connect(
            &engine.crypto,
            store.as_ref(),
            sealed::CacheSlot {
                organization_id: "org_1",
                key: &connect_key,
            },
            CRED_A,
            0,
        )
        .await
        else {
            panic!("expected a hit");
        };
        assert_eq!(*back, response);
    }

    const CRED_A: &str = "oc_agent_aaaaaaaaaaaa_0000000000000000000000000000000000000000000";
    const CRED_A_OTHER_SECRET: &str =
        "oc_agent_aaaaaaaaaaaa_1111111111111111111111111111111111111111111";
    const CRED_B: &str = "oc_agent_bbbbbbbbbbbb_0000000000000000000000000000000000000000000";
    /// A credential that replaced `CRED_A`, cached under the same key.
    const CRED_A_REISSUED: &str =
        "oc_agent_cccccccccccc_0000000000000000000000000000000000000000000";

    /// The organization every key of these tests names.
    fn slot_of(key: &str) -> sealed::CacheSlot<'_> {
        sealed::CacheSlot {
            organization_id: "org_1",
            key,
        }
    }

    async fn seed_bound(store: &dyn CacheStore, key: &str, bound: &Bound) {
        let response = ConnectResponse {
            intercept: true,
            agent_id: Some("agent_1".to_string()),
            ..Default::default()
        };
        store_connect(
            &PolicyEngine::test_stub().crypto,
            store,
            slot_of(key),
            bound,
            &response,
        )
        .await;
    }

    async fn outcome(store: &dyn CacheStore, key: &str, token: &str, now_ms: i64) -> &'static str {
        match load_connect(
            &PolicyEngine::test_stub().crypto,
            store,
            slot_of(key),
            token,
            now_ms,
        )
        .await
        {
            Loaded::Hit(_) => "hit",
            Loaded::Miss => "miss",
            Loaded::Expired => "expired",
        }
    }

    /// An agent credential is cached by its id: the key holds the id, and
    /// neither the key nor the entry holds the token or its secret part.
    #[tokio::test]
    async fn a_credential_is_cached_by_its_id_never_by_the_token() {
        let store = new_store().await;
        let subject = connect_cache_subject(CRED_A).expect("a subject");
        assert_eq!(subject, "cred.aaaaaaaaaaaa");
        let key = connect_cache_key("org_1", "ws_1", &subject, "api.example.com");
        assert_eq!(
            key,
            "connect:v10:org_1:ws_1:cred.aaaaaaaaaaaa:api.example.com"
        );
        // The vault's flush prefix still covers it.
        assert!(key.starts_with(&connect_cache_prefix("org_1", "ws_1")));
        // Not exactly a credential: no subject, so nothing is read or written.
        assert_eq!(connect_cache_subject("aoc_x"), None);
        assert_eq!(connect_cache_subject("oc_agent_nope"), None);

        let bound = Bound::Credential {
            token_id: "aaaaaaaaaaaa".to_string(),
            expires_at_ms: None,
        };
        seed_bound(store.as_ref(), &key, &bound).await;
        let raw = store.get_raw(&key).await.expect("entry");
        for secret in [CRED_A, "0000000000000000000000000000000000000000000"] {
            assert!(!key.contains(secret), "{key}");
            assert!(!raw.contains(secret), "{raw}");
        }
        assert!(!raw.contains("sha256"), "{raw}");
        assert_eq!(outcome(store.as_ref(), &key, CRED_A, 0).await, "hit");
    }

    /// The entry says which proof may read it. Another credential, an old
    /// token, or anything else reads a credential's entry as a miss.
    #[tokio::test]
    async fn a_cache_entry_serves_only_the_proof_it_is_bound_to() {
        let store = new_store().await;
        let key = connect_cache_key("org_1", "ws_1", "shared", "api.example.com");
        seed_bound(
            store.as_ref(),
            &key,
            &Bound::Credential {
                token_id: "aaaaaaaaaaaa".to_string(),
                expires_at_ms: None,
            },
        )
        .await;
        assert_eq!(outcome(store.as_ref(), &key, CRED_A, 0).await, "hit");
        // The secret is not what the cache checks: the door checks it on
        // every request (`resolve` looks the credential up each time). The
        // cache only keeps one credential's entry from another's.
        assert_eq!(
            outcome(store.as_ref(), &key, CRED_A_OTHER_SECRET, 0).await,
            "hit"
        );
        for other in [
            CRED_B,
            "aoc_token",
            "oc_agent_aaaaaaaaaaaa",
            "aaaaaaaaaaaa",
            "",
        ] {
            assert_eq!(
                outcome(store.as_ref(), &key, other, 0).await,
                "miss",
                "{other:?}"
            );
        }
    }

    /// The expiry is checked on the hit, from the entry itself: an expired
    /// credential stops on time with no flush and no database.
    #[tokio::test]
    async fn an_expired_credential_stops_on_a_cache_hit() {
        let store = new_store().await;
        let key = connect_cache_key("org_1", "ws_1", "cred.aaaaaaaaaaaa", "api.example.com");
        seed_bound(
            store.as_ref(),
            &key,
            &Bound::Credential {
                token_id: "aaaaaaaaaaaa".to_string(),
                expires_at_ms: Some(10_000),
            },
        )
        .await;
        assert_eq!(outcome(store.as_ref(), &key, CRED_A, 9_999).await, "hit");
        // The moment itself counts as stopped.
        assert_eq!(
            outcome(store.as_ref(), &key, CRED_A, 10_000).await,
            "expired"
        );
        assert_eq!(
            outcome(store.as_ref(), &key, CRED_A, 10_001).await,
            "expired"
        );
        // Another credential learns nothing about this one's expiry.
        assert_eq!(outcome(store.as_ref(), &key, CRED_B, 10_001).await, "miss");

        // Through the in-tunnel resolver, with the real clock: an entry that
        // stopped a second ago is refused, and the unreachable pool of the
        // stub proves no lookup stood in for it (that would be Internal).
        let engine = PolicyEngine::test_stub();
        let agent = CachedAgent {
            organization_id: "org_1",
            workspace_id: "ws_1",
            agent_id: "agent_1",
            token: CRED_A,
        };
        for (expires_at_ms, expect_hit) in [
            (Some(credentials::now_ms() + 60_000), true),
            (Some(credentials::now_ms() - 1_000), false),
            (None, true),
        ] {
            seed_bound(
                store.as_ref(),
                &key,
                &Bound::Credential {
                    token_id: "aaaaaaaaaaaa".to_string(),
                    expires_at_ms,
                },
            )
            .await;
            let got = resolve_from_cache(agent, "api.example.com", &engine, store.as_ref()).await;
            match (expect_hit, got) {
                (true, Ok(response)) => assert!(response.intercept),
                (false, Err(ConnectError::InvalidToken)) => {}
                (_, other) => panic!("{expires_at_ms:?}: {:?}", other.map(|r| r.intercept)),
            }
        }
    }

    /// What a row binds to: a row found by a credential binds to it, with
    /// its expiry. Any other row binds to nothing and is not cached.
    #[test]
    fn a_resolved_row_binds_to_the_proof_that_found_it() {
        let by_credential = db::AgentRow {
            credential_token_id: Some("aaaaaaaaaaaa".to_string()),
            credential_expires_at_ms: Some(42),
            ..Default::default()
        };
        assert_eq!(
            Bound::of(&by_credential),
            Some(Bound::Credential {
                token_id: "aaaaaaaaaaaa".to_string(),
                expires_at_ms: Some(42),
            })
        );
        assert_eq!(Bound::of(&db::AgentRow::default()), None);
    }

    /// The family is read before any lookup. The stub's pool is unreachable,
    /// so a token that reached a query would come back as an internal error:
    /// a plain refusal proves none ran.
    #[tokio::test]
    async fn a_token_of_another_family_is_refused_before_any_lookup() {
        // Nothing listens there, and a lookup gives up after 300 ms.
        let unreachable = || {
            let pool = sqlx::postgres::PgPoolOptions::new()
                .acquire_timeout(std::time::Duration::from_millis(300))
                .connect_lazy("postgres://unused:unused@127.0.0.1:9/unused")
                .expect("lazy pool");
            PolicyEngine::test_with_pool(pool, std::time::Duration::from_secs(1))
        };
        let engine = unreachable();
        let hex = "ab".repeat(32);
        let body = "0".repeat(43);
        for token in [
            format!("oc_key_abcdefgh2345_{body}"),
            format!("oc_connect_abcdefgh2345_{body}"),
            format!("oc_{hex}"),
            // Old agent tokens, in both of their prefixes.
            "aoc_token".to_string(),
            "oat_token".to_string(),
            format!("oc_org_{hex}"),
            "oc_e2e_key".to_string(),
            "oat".to_string(),
            "agent-id".to_string(),
            "null".to_string(),
            String::new(),
            // An agent credential that is not exactly one.
            "oc_agent_".to_string(),
            "oc_agent_short_secret".to_string(),
            format!("oc_agent_ABCDEFGH2345_{body}"),
            // A well-formed one, on a gateway with no pepper.
            CRED_A.to_string(),
        ] {
            assert!(
                matches!(
                    engine.find_agent(&token).await,
                    Err(ConnectError::InvalidToken)
                ),
                "family {} reached a lookup",
                Family::of(&token).as_str()
            );
        }
        // Positive control: a well-formed credential reaches the lookup once
        // there is a pepper.
        let mut with_pepper = unreachable();
        with_pepper.credentials = Arc::new(credentials::CredentialHasher::new(
            "pepper-vector-source-0123456789abcdefghijklmnopq",
            "",
        ));
        assert!(matches!(
            with_pepper.find_agent(CRED_A).await,
            Err(ConnectError::Internal(_))
        ));
    }

    /// No cache key holds an agent token, whatever the caller passes.
    #[test]
    fn no_cache_key_holds_a_token_prefix() {
        let conn = conn("c1", "github");
        for key in [
            connect_cache_key("org_1", "ws_1", "agent_1", "api.example.com"),
            connect_cache_prefix("org_1", "ws_1"),
            injection_cache_key("org_1", "ws_1", &conn, "api.github.com"),
            injection_cache_prefix("org_1", "ws_1"),
        ] {
            for prefix in ["aoc_", "oc_agent_"] {
                assert!(!key.contains(prefix), "{key}");
            }
        }
    }

    /// An entry from an older shape (plain rules in v2, no profile id in v3,
    /// no item refs before v6) under its own namespace is never read: the
    /// current key is a different key.
    #[test]
    fn the_namespaces_moved_past_the_plain_shape() {
        assert!(connect_cache_prefix("o", "w").starts_with("connect:v10:"));
        assert!(injection_cache_prefix("o", "w").starts_with("app_injection:v5:"));
    }

    /// The redacted Debug of a cached agent never prints its token.
    #[test]
    fn cached_agent_debug_hides_token() {
        let agent = CachedAgent {
            organization_id: "o",
            workspace_id: "w",
            agent_id: "a",
            token: CRED_A,
        };
        let shown = format!("{agent:?}");
        assert!(!shown.contains(CRED_A), "{shown}");
        assert!(shown.contains("<redacted>"));
    }

    #[tokio::test]
    async fn cache_round_trip_with_access_restricted() {
        let store = new_store().await;
        let response = ConnectResponse {
            intercept: true,
            injection_rules: vec![],
            app_connections: vec![],
            workspace_id: Some("proj_restricted".to_string()),
            organization_id: Some("org_restricted".to_string()),
            agent_id: Some("agent_selective".to_string()),
            agent_name: Some("Selective Agent".to_string()),
            agent_identifier: None,
            access_restricted: Some(RestrictedCredential::AppConnections(vec![InactiveApp {
                provider: "resend".to_string(),
                shared_by_organization: true,
            }])),
            credential_unavailable: Some(SecretKind::LlmKey),
            credential_unavailable_vault: None,
            credential_skipped: true,
            plan: "pro".to_string(),
            policy_rules_v2: db::PolicyV2Rules::default(),
            reachable_apps: db::ReachableApps::default(),
            alias_connections: Vec::new(),
        };

        store
            .set(
                "connect:v10:org_restricted:proj_restricted:agent_selective:api.resend.com",
                &response,
                60,
            )
            .await;

        let cached: Option<ConnectResponse> = store
            .get("connect:v10:org_restricted:proj_restricted:agent_selective:api.resend.com")
            .await;
        let cached = cached.expect("should be cached");
        assert_eq!(cached, response);
        assert_eq!(cached.workspace_id.as_deref(), Some("proj_restricted"));
    }

    /// A rolling deploy shares the connect cache between versions. An entry
    /// from a gateway that cached `access_restricted` in an older shape (a
    /// bare bool, or the kind-only string) must read as a miss (re-resolve)
    /// here, never as "not restricted".
    #[tokio::test]
    async fn cached_legacy_access_restricted_reads_as_a_miss() {
        let store = new_store().await;
        for legacy_value in [serde_json::json!(true), serde_json::json!("app_connection")] {
            let mut legacy = serde_json::to_value(ConnectResponse::default()).unwrap();
            legacy["access_restricted"] = legacy_value.clone();
            store.set("connect:legacy", &legacy, 60).await;

            let cached: Option<ConnectResponse> = store.get("connect:legacy").await;
            assert!(cached.is_none(), "{legacy_value}");
        }
    }

    fn secret_row(type_: &str, host_pattern: &str) -> db::SecretRow {
        db::SecretRow {
            id: format!("{type_}-{host_pattern}"),
            name: "secret".to_string(),
            scope: "workspace".to_string(),
            type_: type_.to_string(),
            value_source: "inline".to_string(),
            encrypted_value: None,
            op_ref: None,
            keepersecurity_ref: None,
            host_pattern: host_pattern.to_string(),
            path_pattern: None,
            injection_config: None,
            metadata: None,
            ..Default::default()
        }
    }

    /// A custom PostHog secret on a host the app registry also serves. The
    /// kind comes from the secret, not from the host, so it
    /// is a custom secret even though `app.posthog.com` belongs to an app.
    #[test]
    fn restricted_secret_kind_follows_the_secret_not_the_host() {
        let secrets = [secret_row("generic", "app.posthog.com")];
        assert_eq!(
            restricted_secret_kind(&secrets, "app.posthog.com"),
            Some(SecretKind::Custom)
        );
        assert_eq!(restricted_secret_kind(&secrets, "eu.posthog.com"), None);
    }

    #[test]
    fn restricted_secret_kind_splits_llm_keys_from_custom_secrets() {
        let key = || secret_row("anthropic", "api.anthropic.com");
        let custom = || secret_row("generic", "api.anthropic.com");
        assert_eq!(
            restricted_secret_kind(&[key()], "api.anthropic.com"),
            Some(SecretKind::LlmKey)
        );
        // Both on one host: the custom secret was scoped there on purpose, so
        // its page wins whichever row the query returns first.
        for secrets in [[key(), custom()], [custom(), key()]] {
            assert_eq!(
                restricted_secret_kind(&secrets, "api.anthropic.com"),
                Some(SecretKind::Custom)
            );
        }
    }

    /// The injection predicate decides, carve-outs included: an OpenAI key
    /// never injects on its OAuth token host, so it restricts nothing there.
    #[test]
    fn restricted_secret_kind_ignores_secrets_that_would_not_inject() {
        let secrets = [secret_row("openai", "*.openai.com")];
        assert_eq!(restricted_secret_kind(&secrets, "auth.openai.com"), None);
        assert_eq!(
            restricted_secret_kind(&secrets, "api.openai.com"),
            Some(SecretKind::LlmKey)
        );
    }

    fn guidance_row(id: &str, provider: &str, scope: &str) -> db::GuidanceConnectionRow {
        db::GuidanceConnectionRow {
            id: id.to_string(),
            provider: provider.to_string(),
            scope: scope.to_string(),
            reauth_required: false,
        }
    }

    fn inactive(provider: &str, shared_by_organization: bool) -> InactiveApp {
        InactiveApp {
            provider: provider.to_string(),
            shared_by_organization,
        }
    }

    /// One entry per app, in the order its first account was connected; it
    /// reads as the organization's only while every such account is.
    #[test]
    fn inactive_apps_groups_accounts_by_app() {
        let rows = [
            guidance_row("c1", "resend", "organization"),
            guidance_row("c2", "gmail", "organization"),
            guidance_row("c3", "gmail", "workspace"),
            guidance_row("c4", "resend", "organization"),
        ];
        assert_eq!(
            inactive_apps(&rows, &db::InjectSelection::default()),
            vec![inactive("resend", true), inactive("gmail", false)]
        );
    }

    /// An account the agent already holds, by id or through a provider-level
    /// grant at its level, is not "off"; one waiting on a reconnect cannot be
    /// fixed by switching it on. An app left with no such account is absent.
    #[test]
    fn inactive_apps_skips_granted_and_reauth_accounts() {
        let mut needs_reconnect = guidance_row("c3", "github", "workspace");
        needs_reconnect.reauth_required = true;
        let rows = [
            guidance_row("c1", "resend", "workspace"),
            guidance_row("c2", "gmail", "organization"),
            needs_reconnect,
            guidance_row("c4", "gmail", "workspace"),
        ];
        let mut selection = db::InjectSelection::default();
        selection.connections.insert("c1".to_string(), None);
        selection
            .app_scopes
            .push(("gmail".to_string(), "organization".to_string()));
        assert_eq!(
            inactive_apps(&rows, &selection),
            vec![inactive("gmail", false)]
        );
    }

    /// On a host several apps share, only the app serving the request's path
    /// is offered: a Calendar account never answers for a Gmail request.
    #[test]
    fn inactive_app_for_follows_the_request_path() {
        let apps = [inactive("google-calendar", true), inactive("gmail", false)];
        let host = "www.googleapis.com";
        assert_eq!(
            inactive_app_for(&apps, host, "/gmail/v1/users/me/messages"),
            Some(&apps[1])
        );
        assert_eq!(
            inactive_app_for(&apps[..1], host, "/gmail/v1/users/me/messages"),
            None
        );
        assert_eq!(inactive_app_for(&apps, host, "/drive/v3/files"), None);
    }

    // ── credential_host_mismatch ─────────────────────────────────────────

    #[test]
    fn credential_host_mismatch_skipped_for_non_gated_provider() {
        // Rules without credential_host_field are never gated, even if the
        // hostname looks unrelated to any stored credential.
        let creds = serde_json::json!({ "access_token": "t" });
        assert!(!credential_host_mismatch(
            "github",
            Some(&creds),
            "api.github.com"
        ));
        assert!(!credential_host_mismatch("resend", None, "api.resend.com"));
    }

    #[test]
    fn credential_host_mismatch_false_when_hosts_match() {
        let creds = serde_json::json!({
            "access_token": "t",
            "token": "t",
            "subdomain": "mycompany.jfrog.io",
        });
        assert!(!credential_host_mismatch(
            "jfrog-artifactory",
            Some(&creds),
            "mycompany.jfrog.io"
        ));
    }

    #[test]
    fn credential_host_mismatch_false_with_scheme_and_case() {
        // Stored value may be a full URL or differently-cased; both sides are
        // normalized before comparison.
        let creds = serde_json::json!({ "subdomain": "https://MyCompany.JFrog.io/" });
        assert!(!credential_host_mismatch(
            "jfrog-artifactory",
            Some(&creds),
            "mycompany.jfrog.io"
        ));
    }

    #[test]
    fn credential_host_mismatch_other_tenant() {
        // A malicious dependency hitting evil.jfrog.io must NOT receive the
        // token stored for mycompany.jfrog.io.
        let creds = serde_json::json!({ "subdomain": "mycompany.jfrog.io" });
        assert!(credential_host_mismatch(
            "jfrog-artifactory",
            Some(&creds),
            "evil.jfrog.io"
        ));
    }

    #[test]
    fn credential_host_mismatch_snowflake_other_tenant() {
        // Snowflake's PAT is gated on the connection's stored `host` — a
        // request to another tenant's *.snowflakecomputing.com account must
        // NOT receive it, and the matching host must.
        let creds = serde_json::json!({
            "access_token": "pat",
            "host": "myorg-myaccount.snowflakecomputing.com",
        });
        assert!(credential_host_mismatch(
            "snowflake",
            Some(&creds),
            "evil-tenant.snowflakecomputing.com"
        ));
        assert!(!credential_host_mismatch(
            "snowflake",
            Some(&creds),
            "myorg-myaccount.snowflakecomputing.com"
        ));
        // A connection stored without a host field fails closed.
        let no_host = serde_json::json!({ "access_token": "pat" });
        assert!(credential_host_mismatch(
            "snowflake",
            Some(&no_host),
            "myorg-myaccount.snowflakecomputing.com"
        ));
    }

    #[test]
    fn credential_host_mismatch_missing_or_empty_subdomain() {
        // No subdomain field at all.
        let creds = serde_json::json!({ "access_token": "t" });
        assert!(credential_host_mismatch(
            "jfrog-artifactory",
            Some(&creds),
            "mycompany.jfrog.io"
        ));
        // Empty subdomain.
        let empty = serde_json::json!({ "subdomain": "" });
        assert!(credential_host_mismatch(
            "jfrog-artifactory",
            Some(&empty),
            "mycompany.jfrog.io"
        ));
        // No credentials at all.
        assert!(credential_host_mismatch(
            "jfrog-artifactory",
            None,
            "mycompany.jfrog.io"
        ));
    }

    #[test]
    fn credential_host_mismatch_similar_subdomain() {
        // The gate compares the FULL host, so a stored host must not be matched
        // by a similarly-named subdomain on the same suffix.
        let creds = serde_json::json!({ "subdomain": "mycompany.jfrog.io" });
        assert!(credential_host_mismatch(
            "jfrog-artifactory",
            Some(&creds),
            "mycompany-clone.jfrog.io"
        ));
    }

    // ── credential_host_gate (the bound host the mismatch reports) ────────

    #[test]
    fn credential_host_gate_reports_the_normalized_bound_host() {
        // The verdict carries the host the agent SHOULD have used, normalized
        // the same way the comparison is — so the 421 can name it verbatim.
        let creds = serde_json::json!({ "instance_host": "https://Acme.My.Salesforce.com/" });
        assert_eq!(
            credential_host_gate("salesforce", Some(&creds), "your-domain.my.salesforce.com"),
            HostGate::Mismatch {
                bound_host: Some("acme.my.salesforce.com".to_string())
            }
        );
        assert_eq!(
            credential_host_gate("salesforce", Some(&creds), "acme.my.salesforce.com"),
            HostGate::Pass
        );
    }

    #[test]
    fn credential_host_gate_fail_closed_reports_no_bound_host() {
        // A missing or empty stored host still refuses (unchanged), and says
        // so honestly: `None`, never a guess — the agent is told to reconnect.
        let missing = serde_json::json!({ "access_token": "pat" });
        assert_eq!(
            credential_host_gate("snowflake", Some(&missing), "x.snowflakecomputing.com"),
            HostGate::Mismatch { bound_host: None }
        );
        let empty = serde_json::json!({ "host": "" });
        assert_eq!(
            credential_host_gate("snowflake", Some(&empty), "x.snowflakecomputing.com"),
            HostGate::Mismatch { bound_host: None }
        );
        assert_eq!(
            credential_host_gate("snowflake", None, "x.snowflakecomputing.com"),
            HostGate::Mismatch { bound_host: None }
        );
    }

    #[test]
    fn zendesk_credential_host_gate_pins_the_connection_account() {
        let own = serde_json::json!({ "instance_host": "acme.zendesk.com" });
        assert_eq!(
            credential_host_gate("zendesk", Some(&own), "acme.zendesk.com"),
            HostGate::Pass
        );
        assert_eq!(
            credential_host_gate("zendesk", Some(&own), "other.zendesk.com"),
            HostGate::Mismatch {
                bound_host: Some("acme.zendesk.com".to_string())
            }
        );
        for creds in [
            None,
            Some(serde_json::json!({})),
            Some(serde_json::json!({"instance_host":""})),
            Some(serde_json::json!({"instance_host":"acme.zendesk.com.evil.test"})),
        ] {
            assert_eq!(
                credential_host_gate("zendesk", creds.as_ref(), "acme.zendesk.com"),
                HostGate::Mismatch { bound_host: None }
            );
        }
    }

    #[test]
    fn credential_host_gate_passes_ungated_providers() {
        assert_eq!(
            credential_host_gate("github", Some(&serde_json::json!({})), "api.github.com"),
            HostGate::Pass
        );
        assert_eq!(
            credential_host_gate("resend", None, "api.resend.com"),
            HostGate::Pass
        );
    }

    /// Security negative control: the bound host is echoed to the agent as a
    /// destination, so a stored value OUTSIDE the provider's own zone (typo,
    /// pasted URL of another site, a hostile value in the row) must still
    /// refuse injection AND must not be vouched for — it reads as "no bound
    /// host" and the agent is told to reconnect, never to go there.
    #[test]
    fn credential_host_gate_never_vouches_for_an_out_of_zone_bound_host() {
        for stored in [
            "evil.example.com",
            "https://attacker.test/",
            "acme.jfrog.io.evil.test",
            "jfrog.io", // the bare suffix — not a tenant host
        ] {
            let creds = serde_json::json!({ "subdomain": stored });
            assert_eq!(
                credential_host_gate("jfrog-artifactory", Some(&creds), "other.jfrog.io"),
                HostGate::Mismatch { bound_host: None },
                "stored {stored:?} must not be echoed as a destination"
            );
        }
        // And a Salesforce connection cannot be made to point at a JFrog host.
        let creds = serde_json::json!({ "instance_host": "acme.jfrog.io" });
        assert_eq!(
            credential_host_gate("salesforce", Some(&creds), "wrong.my.salesforce.com"),
            HostGate::Mismatch { bound_host: None }
        );
    }

    // ── HostMismatch resolution ───────────────────────────────────────────

    /// A stored host that normalizes to something other than a bare
    /// hostname (a `?`/`#`/`@` survives `normalize_host`) is never echoed to
    /// the agent as a destination, on either the gated or the alias path.
    #[test]
    fn bound_host_with_url_syntax_is_never_vouched_for() {
        for raw in [
            "acme.my.salesforce.com?x=.evil.test",
            "acme.my.salesforce.com#frag",
            "user@acme.my.salesforce.com",
        ] {
            let creds = serde_json::json!({ "instance_host": raw });
            assert!(
                matches!(
                    credential_host_gate("salesforce", Some(&creds), "other.my.salesforce.com"),
                    HostGate::Mismatch { bound_host: None }
                ),
                "{raw}"
            );
            let row = db::AppConnectionRow {
                id: "c".into(),
                provider: "salesforce".into(),
                scope: "workspace".into(),
                owner_org_id: "org_1".into(),
                credentials: None,
                label: None,
                metadata: Some(serde_json::json!({ "bound_host": raw })),
                access_limit: None,
                ..Default::default()
            };
            let choices = alias_host_choices(&[row]).expect("one choice");
            assert_eq!(choices[0].host, None, "{raw}");
        }
    }

    /// A connection row with REAL encrypted credentials, so resolution walks
    /// the decrypt → parse → host-gate path exactly as production does.
    async fn gated_conn(
        engine: &PolicyEngine,
        id: &str,
        provider: &str,
        creds: serde_json::Value,
    ) -> db::AppConnectionRow {
        db::AppConnectionRow {
            id: id.into(),
            provider: provider.into(),
            scope: "workspace".into(),
            owner_org_id: "org_1".into(),
            credentials: Some(
                engine
                    .crypto
                    .encrypt(
                        &creds.to_string(),
                        // The row's own owner, as resolution opens it.
                        &crypto::owners::APP_CONNECTION_CREDENTIALS.owner("org_1", id),
                    )
                    .await
                    .expect("encrypt"),
            ),
            label: Some(format!("{id}-label")),
            metadata: None,
            access_limit: None,
            ..Default::default()
        }
    }

    /// A granted Salesforce connection bound to one org, and a request to the
    /// docs' placeholder host: the mismatch is reported with the bound host,
    /// and nothing is injected or cached.
    #[tokio::test]
    async fn single_gated_connection_on_wrong_host_reports_mismatch_with_bound_host() {
        let engine = PolicyEngine::test_stub();
        let store = new_store().await;
        let c = gated_conn(
            &engine,
            "sf1",
            "salesforce",
            serde_json::json!({
                "access_token": "t",
                "instance_host": "acme.my.salesforce.com",
            }),
        )
        .await;

        let res = engine
            .resolve_app_injection_for_request(
                std::slice::from_ref(&c),
                "your-domain.my.salesforce.com",
                Some("/services/data/v60.0/sobjects/Opportunity"),
                None,
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        match res {
            AppConnectionResult::HostMismatch { connections } => {
                assert_eq!(connections.len(), 1);
                assert_eq!(connections[0].id, "sf1");
                assert_eq!(connections[0].provider, "salesforce");
                assert_eq!(connections[0].label.as_deref(), Some("sf1-label"));
                assert_eq!(
                    connections[0].host.as_deref(),
                    Some("acme.my.salesforce.com")
                );
            }
            _ => panic!("expected HostMismatch"),
        }
        // The refusal still writes no cache entry: the token never enters the
        // cache under the wrong host.
        let key = injection_cache_key("o1", "p1", &c, "your-domain.my.salesforce.com");
        assert!(store.get_raw(&key).await.is_none(), "{key}");
    }

    /// The explicit-id branch (the agent already pinned the account) reports
    /// the same mismatch: a pin decides WHICH account, not which host.
    #[tokio::test]
    async fn pinned_gated_connection_on_wrong_host_reports_mismatch() {
        let engine = PolicyEngine::test_stub();
        let store = new_store().await;
        let c = gated_conn(
            &engine,
            "jf1",
            "jfrog-artifactory",
            serde_json::json!({ "access_token": "t", "subdomain": "acme.jfrog.io" }),
        )
        .await;

        let res = engine
            .resolve_app_injection_for_request(
                std::slice::from_ref(&c),
                "other.jfrog.io",
                Some("/artifactory/api/npm/npm/"),
                Some("jf1"),
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        match res {
            AppConnectionResult::HostMismatch { connections } => {
                assert_eq!(connections[0].host.as_deref(), Some("acme.jfrog.io"));
            }
            _ => panic!("expected HostMismatch"),
        }
    }

    /// Multi-provider merge: a mismatching connection beside one that SERVES
    /// the request is irrelevant to it — the serving sibling's rules win and
    /// no mismatch surfaces. (Two providers with one connection each is the
    /// no-ambiguity merge branch.)
    #[tokio::test]
    async fn mismatch_is_swallowed_when_a_sibling_connection_injects() {
        let engine = PolicyEngine::test_stub();
        let store = new_store().await;
        // A Snowflake connection bound elsewhere...
        let gated = gated_conn(
            &engine,
            "snow1",
            "snowflake",
            serde_json::json!({ "access_token": "pat", "host": "acme.snowflakecomputing.com" }),
        )
        .await;
        // ...and an unrelated provider whose rules are pre-seeded for this host
        // (the cache path, so no decrypt/refresh is attempted for it).
        let sibling = conn("gh1", "github");
        seed_app_injection(
            &store,
            &sibling,
            "other.snowflakecomputing.com",
            vec![bearer_rule("/*", "gh")],
            None,
            None,
        )
        .await;

        let res = engine
            .resolve_app_injection_for_request(
                &[gated, sibling],
                "other.snowflakecomputing.com",
                Some("/api/v2/statements"),
                None,
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        match res {
            AppConnectionResult::Rules { rules, .. } => assert_eq!(rules.len(), 1),
            _ => panic!("expected the sibling's Rules"),
        }
    }

    /// Multi-connection merge where the ONLY gated connection mismatches and
    /// its sibling contributes nothing: the mismatch surfaces (with its bound
    /// host) instead of an empty `Rules`. A genuine two-mismatch merge cannot
    /// be built here because each gated suffix belongs to a single provider,
    /// so the loop's accumulation is exercised through the empty-sibling arm.
    #[tokio::test]
    async fn mismatch_surfaces_when_the_sibling_contributes_nothing() {
        let engine = PolicyEngine::test_stub();
        let store = new_store().await;
        let a = gated_conn(
            &engine,
            "snow1",
            "snowflake",
            serde_json::json!({ "access_token": "pat", "host": "acme.snowflakecomputing.com" }),
        )
        .await;
        // A non-gated provider with no credentials: `NoConnections`, merges
        // nothing, so the accumulated rules stay empty.
        let b = conn("gh1", "github");

        let res = engine
            .resolve_app_injection_for_request(
                &[a, b],
                "other.snowflakecomputing.com",
                Some("/api/v2/statements"),
                None,
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        match res {
            AppConnectionResult::HostMismatch { connections } => {
                assert_eq!(connections.len(), 1);
                assert_eq!(connections[0].id, "snow1");
                assert_eq!(
                    connections[0].host.as_deref(),
                    Some("acme.snowflakecomputing.com")
                );
            }
            _ => panic!("expected HostMismatch"),
        }
    }

    /// The matching host is untouched by all of this: same connection, the
    /// bound host, and resolution proceeds past the gate (here into token
    /// resolution, which for a plain api_key connection yields rules).
    #[tokio::test]
    async fn gated_connection_on_bound_host_still_injects() {
        let engine = PolicyEngine::test_stub();
        let store = new_store().await;
        let c = gated_conn(
            &engine,
            "jf1",
            "jfrog-artifactory",
            serde_json::json!({ "access_token": "t", "subdomain": "acme.jfrog.io" }),
        )
        .await;

        let res = engine
            .resolve_app_injection_for_request(
                std::slice::from_ref(&c),
                "acme.jfrog.io",
                Some("/artifactory/api/npm/npm/"),
                None,
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        match res {
            AppConnectionResult::Rules { rules, .. } => {
                assert!(!rules.is_empty(), "the bound host must inject");
            }
            _ => panic!("expected Rules"),
        }
    }

    // ── narrow_connections_by_path ────────────────────────────────────────

    fn conn(id: &str, provider: &str) -> db::AppConnectionRow {
        db::AppConnectionRow {
            id: id.into(),
            provider: provider.into(),
            scope: "workspace".into(),
            owner_org_id: "org_1".into(),
            credentials: None,
            label: None,
            metadata: None,
            access_limit: None,
            ..Default::default()
        }
    }

    fn ids(conns: &[db::AppConnectionRow]) -> Vec<&str> {
        conns.iter().map(|c| c.id.as_str()).collect()
    }

    // ── serves-path metadata gating ─────────────────────────────────────

    fn bearer_rule(pattern: &str, token: &str) -> InjectionRule {
        InjectionRule {
            path_pattern: pattern.to_string(),
            injections: vec![Injection::SetHeader {
                name: "authorization".to_string(),
                value: format!("Bearer {token}").into(),
            }],
            secret: None,
            item: None,
            allow_plain_http: false,
        }
    }

    async fn seed_app_injection(
        cache: &Arc<dyn CacheStore>,
        conn: &db::AppConnectionRow,
        hostname: &str,
        rules: Vec<InjectionRule>,
        rewrite_host: Option<&str>,
        connection_label: Option<&str>,
    ) {
        seed_app_injection_cache(
            cache,
            "o1",
            "p1",
            conn,
            hostname,
            rules,
            rewrite_host,
            connection_label,
        )
        .await;
    }

    #[tokio::test]
    async fn single_connection_metadata_gated_to_serving_path() {
        let engine = PolicyEngine::test_stub();
        let store = new_store().await;
        let mut c = conn("c1", "google-calendar");
        c.access_limit = Some(serde_json::json!({"folders": ["x"]}));
        seed_app_injection(
            &store,
            &c,
            "www.googleapis.com",
            vec![bearer_rule("/calendar/*", "cal")],
            Some("rw.example.com"),
            Some("Cal"),
        )
        .await;

        // Non-serving path (/youtube): rules still returned, metadata dropped.
        let res = engine
            .resolve_app_injection_for_request(
                std::slice::from_ref(&c),
                "www.googleapis.com",
                Some("/youtube/v3/search"),
                None,
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        match res {
            AppConnectionResult::Rules {
                rules,
                rewrite_host,
                connection_label,
                finalizer,
                body_transform,
                access_limit,
                connection_id,
                ..
            } => {
                assert_eq!(rules.len(), 1);
                assert!(rewrite_host.is_none());
                assert!(connection_label.is_none());
                assert!(finalizer.is_none());
                assert!(body_transform.is_none());
                assert!(access_limit.is_none());
                assert!(connection_id.is_none(), "winner id follows the wipe law");
            }
            _ => panic!("expected Rules"),
        }

        // Serving path (/calendar): metadata kept.
        let res = engine
            .resolve_app_injection_for_request(
                std::slice::from_ref(&c),
                "www.googleapis.com",
                Some("/calendar/v3/events"),
                None,
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        match res {
            AppConnectionResult::Rules {
                rewrite_host,
                connection_label,
                access_limit,
                connection_id,
                ..
            } => {
                assert_eq!(rewrite_host.as_deref(), Some("rw.example.com"));
                assert_eq!(connection_label.as_deref(), Some("Cal"));
                assert!(access_limit.is_some());
                assert_eq!(connection_id.as_deref(), Some("c1"));
            }
            _ => panic!("expected Rules"),
        }
    }

    #[tokio::test]
    async fn explicit_connection_id_keeps_metadata_off_path() {
        let engine = PolicyEngine::test_stub();
        let store = new_store().await;
        let c = conn("c1", "google-calendar");
        seed_app_injection(
            &store,
            &c,
            "www.googleapis.com",
            vec![bearer_rule("/calendar/*", "cal")],
            Some("rw.example.com"),
            Some("Cal"),
        )
        .await;

        // An explicit x-onecli-connection-id is a deliberate override: the
        // serves-path gate does not apply — unless another attached
        // connection actually serves the path (see the fallback test below).
        // Here the pinned connection is the only one, so the pin stands even
        // off-path.
        let res = engine
            .resolve_app_injection_for_request(
                std::slice::from_ref(&c),
                "www.googleapis.com",
                Some("/youtube/v3/search"),
                Some("c1"),
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        match res {
            AppConnectionResult::Rules {
                rewrite_host,
                connection_label,
                connection_id,
                ..
            } => {
                assert_eq!(rewrite_host.as_deref(), Some("rw.example.com"));
                assert_eq!(connection_label.as_deref(), Some("Cal"));
                assert_eq!(
                    connection_id.as_deref(),
                    Some("c1"),
                    "an explicit override names the winner even off-path"
                );
            }
            _ => panic!("expected Rules"),
        }
    }

    #[tokio::test]
    async fn mismatched_pin_falls_back_to_the_connection_that_serves_the_path() {
        // A Gmail connection id pinned on a CALENDAR request (the shared
        // www.googleapis.com host). The pin names an account, not a provider:
        // honoring it would build only /gmail/* rules, which self-select away
        // from this path, so nothing injects and Google's 401 surfaces as a
        // bogus `access_restricted`. The Calendar connection serves the path,
        // so it wins instead.
        let engine = PolicyEngine::test_stub();
        let store = new_store().await;
        let cal = conn("c1", "google-calendar");
        let gm = conn("c2", "gmail");
        seed_app_injection(
            &store,
            &cal,
            "www.googleapis.com",
            vec![bearer_rule("/calendar/*", "cal")],
            None,
            Some("Cal"),
        )
        .await;
        seed_app_injection(
            &store,
            &gm,
            "www.googleapis.com",
            vec![bearer_rule("/gmail/*", "gm")],
            None,
            Some("Gm"),
        )
        .await;

        let conns = vec![cal, gm.clone()];
        let res = engine
            .resolve_app_injection_for_request(
                &conns,
                "www.googleapis.com",
                Some("/calendar/v3/calendars/primary/events"),
                Some("c2"),
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        match res {
            AppConnectionResult::Rules {
                connection_id,
                rules,
                ..
            } => {
                assert_eq!(
                    connection_id.as_deref(),
                    Some("c1"),
                    "the calendar connection serves this path and must win"
                );
                assert!(rules.iter().any(|r| r.path_pattern == "/calendar/*"));
            }
            _ => panic!("expected Rules"),
        }

        // With no other connection serving the path, the pin still stands.
        let only_gmail = vec![gm];
        let res = engine
            .resolve_app_injection_for_request(
                &only_gmail,
                "www.googleapis.com",
                Some("/calendar/v3/calendars/primary/events"),
                Some("c2"),
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        assert!(matches!(res, AppConnectionResult::Rules { .. }));
    }

    #[tokio::test]
    async fn mismatched_pin_with_two_serving_accounts_stays_ambiguous() {
        // A Gmail pin on a CALENDAR path where TWO Calendar accounts are
        // attached: ignoring the pin must never silently pick one of them —
        // account choice is the agent's, so the fallback lands on the same
        // Ambiguous 409 the no-pin path would give (the response names the
        // choices and the pin header to send).
        let engine = PolicyEngine::test_stub();
        let store = new_store().await;
        let cal_a = conn("c1", "google-calendar");
        let cal_b = conn("c2", "google-calendar");
        let gm = conn("c3", "gmail");
        seed_app_injection(
            &store,
            &cal_a,
            "www.googleapis.com",
            vec![bearer_rule("/calendar/*", "cal-a")],
            None,
            Some("Cal A"),
        )
        .await;
        seed_app_injection(
            &store,
            &cal_b,
            "www.googleapis.com",
            vec![bearer_rule("/calendar/*", "cal-b")],
            None,
            Some("Cal B"),
        )
        .await;
        seed_app_injection(
            &store,
            &gm,
            "www.googleapis.com",
            vec![bearer_rule("/gmail/*", "gm")],
            None,
            Some("Gm"),
        )
        .await;

        let conns = vec![cal_a, cal_b, gm];
        let res = engine
            .resolve_app_injection_for_request(
                &conns,
                "www.googleapis.com",
                Some("/calendar/v3/calendars/primary/events"),
                Some("c3"),
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        match res {
            AppConnectionResult::Ambiguous { connections } => {
                let mut ids: Vec<&str> = connections.iter().map(|c| c.id.as_str()).collect();
                ids.sort_unstable();
                assert_eq!(ids, vec!["c1", "c2"], "both Calendar accounts offered");
            }
            _ => panic!("expected Ambiguous"),
        }
    }

    #[tokio::test]
    async fn merge_loop_drops_metadata_when_no_provider_serves() {
        // Two providers, neither serving the request path (/youtube): the
        // empty-narrow fallback keeps both, their rules merge (they
        // self-select at apply time), and no one's metadata is adopted.
        let engine = PolicyEngine::test_stub();
        let store = new_store().await;
        let cal = conn("c1", "google-calendar");
        let gm = conn("c2", "gmail");
        seed_app_injection(
            &store,
            &cal,
            "www.googleapis.com",
            vec![bearer_rule("/calendar/*", "cal")],
            Some("cal.example.com"),
            Some("Cal"),
        )
        .await;
        seed_app_injection(
            &store,
            &gm,
            "www.googleapis.com",
            vec![bearer_rule("/gmail/*", "gm")],
            Some("gm.example.com"),
            Some("Gm"),
        )
        .await;

        let res = engine
            .resolve_app_injection_for_request(
                &[cal, gm],
                "www.googleapis.com",
                Some("/youtube/v3/search"),
                None,
                "o1",
                "p1",
                &*store,
            )
            .await
            .unwrap();
        match res {
            AppConnectionResult::Rules {
                rules,
                rewrite_host,
                connection_label,
                access_limit,
                connection_id,
                ..
            } => {
                assert_eq!(rules.len(), 2);
                assert!(rewrite_host.is_none());
                assert!(connection_label.is_none());
                assert!(access_limit.is_none());
                assert!(connection_id.is_none(), "no serving provider → no winner");
            }
            _ => panic!("expected Rules"),
        }
    }

    #[test]
    fn narrow_calendar_request_selects_calendar_connection() {
        // Beside two Gmail accounts, a Calendar request must narrow to the
        // single Calendar connection, so it injects without an
        // x-onecli-connection-id header.
        let conns = vec![
            conn("gmail1", "gmail"),
            conn("gmail2", "gmail"),
            conn("cal1", "google-calendar"),
            conn("drive1", "google-drive"),
        ];
        let narrowed = narrow_connections_by_path(
            &conns,
            "www.googleapis.com",
            Some("/calendar/v3/calendars/primary/events"),
        );
        assert_eq!(ids(&narrowed), vec!["cal1"]);
    }

    #[test]
    fn narrow_gmail_request_keeps_both_gmail_accounts() {
        // A Gmail request with two Gmail accounts stays genuinely ambiguous —
        // narrowing keeps both so the caller still asks for a connection-id.
        let conns = vec![
            conn("gmail1", "gmail"),
            conn("gmail2", "gmail"),
            conn("cal1", "google-calendar"),
        ];
        let narrowed = narrow_connections_by_path(
            &conns,
            "www.googleapis.com",
            Some("/gmail/v1/users/me/messages"),
        );
        assert_eq!(ids(&narrowed), vec!["gmail1", "gmail2"]);
    }

    #[test]
    fn narrow_falls_back_to_full_set_when_nothing_serves_path() {
        // No connection serves the path: the full set comes back, never an
        // empty one.
        let conns = vec![conn("gmail1", "gmail"), conn("gmail2", "gmail")];
        let narrowed =
            narrow_connections_by_path(&conns, "www.googleapis.com", Some("/calendar/v3"));
        assert_eq!(ids(&narrowed), vec!["gmail1", "gmail2"]);
    }

    #[test]
    fn narrow_leaves_dedicated_host_untouched() {
        // gmail.googleapis.com is not path-scoped (single provider, no path
        // prefix), so the full set is returned — two Gmail accounts stay
        // ambiguous there, which is correct.
        let conns = vec![conn("gmail1", "gmail"), conn("gmail2", "gmail")];
        let narrowed = narrow_connections_by_path(
            &conns,
            "gmail.googleapis.com",
            Some("/gmail/v1/users/me/messages"),
        );
        assert_eq!(ids(&narrowed), vec!["gmail1", "gmail2"]);
    }

    #[test]
    fn narrow_without_request_path_returns_full_set() {
        let conns = vec![conn("gmail1", "gmail"), conn("cal1", "google-calendar")];
        let narrowed = narrow_connections_by_path(&conns, "www.googleapis.com", None);
        assert_eq!(ids(&narrowed), vec!["gmail1", "cal1"]);
    }

    #[test]
    fn narrow_leaves_non_google_host_untouched() {
        let conns = vec![conn("github1", "github")];
        let narrowed = narrow_connections_by_path(&conns, "api.github.com", Some("/repos/foo/bar"));
        assert_eq!(ids(&narrowed), vec!["github1"]);
    }

    #[test]
    fn narrow_single_connection_is_returned_borrowed_unchanged() {
        // A single connection can't be disambiguated: it is returned as-is and
        // without a clone (Borrowed), even on a path-scoped host it does not
        // serve — the common single-account case stays on the zero-copy path.
        let conns = vec![conn("gmail1", "gmail")];
        let narrowed =
            narrow_connections_by_path(&conns, "www.googleapis.com", Some("/calendar/v3"));
        assert_eq!(ids(&narrowed), vec!["gmail1"]);
        assert!(matches!(narrowed, Cow::Borrowed(_)));
    }
}

#[cfg(test)]
mod stamp_access_limits_tests {
    use super::*;

    fn conn(id: &str) -> db::AppConnectionRow {
        db::AppConnectionRow {
            id: id.into(),
            provider: "github-app".into(),
            scope: "workspace".into(),
            owner_org_id: "org_1".into(),
            credentials: None,
            label: None,
            metadata: None,
            // The SELECTs hardcode NULL here, so every row starts unscoped.
            access_limit: None,
            ..Default::default()
        }
    }

    fn selection(
        connections: &[(&str, Option<serde_json::Value>)],
        boundaries: &[(&str, serde_json::Value)],
    ) -> db::InjectSelection {
        db::InjectSelection {
            connections: connections
                .iter()
                .map(|(id, p)| ((*id).to_string(), p.clone()))
                .collect(),
            boundaries: boundaries
                .iter()
                .map(|(id, b)| ((*id).to_string(), b.clone()))
                .collect(),
            ..Default::default()
        }
    }

    /// A test double for a scope hook that attaches whichever side is
    /// present. The real composition is tested beside it, in private code;
    /// here it is the WHICH-side-reaches-the-row wiring that is pinned.
    struct AttachPresent;
    impl context::hooks::RequestScope for AttachPresent {
        fn attach(
            &self,
            bound: Option<&serde_json::Value>,
            selection: Option<&serde_json::Value>,
        ) -> Option<serde_json::Value> {
            selection.or(bound).cloned()
        }
    }

    /// The whole truth table of what a connection may reach, by how it was
    /// granted and whether the organization bounds it.
    #[test]
    fn stamps_the_scope_each_connection_may_actually_reach() {
        let mut rows = vec![conn("named"), conn("by-provider"), conn("unbounded")];
        let sel = selection(
            &[
                // Named grant: its own selection (the fold already composed the
                // boundary in, so re-applying must not change it).
                (
                    "named",
                    Some(serde_json::json!({ "repositories": ["org/a"] })),
                ),
                ("unbounded", Some(serde_json::json!({ "folders": ["/x"] }))),
            ],
            &[
                ("named", serde_json::json!({ "repositories": ["org/a"] })),
                // Granted by provider scope: the fold never saw this id, so the
                // boundary can only be applied here.
                (
                    "by-provider",
                    serde_json::json!({ "repositories": ["org/b"] }),
                ),
            ],
        );

        stamp_access_limits(&mut rows, &sel, &AttachPresent);

        assert_eq!(
            rows[0].access_limit,
            Some(serde_json::json!({ "repositories": ["org/a"] })),
            "a named grant keeps its composed scope — re-application is a no-op"
        );
        assert_eq!(
            rows[1].access_limit,
            Some(serde_json::json!({ "repositories": ["org/b"] })),
            "a provider-level grant inherits the boundary it never named"
        );
        assert_eq!(
            rows[2].access_limit,
            Some(serde_json::json!({ "folders": ["/x"] })),
            "with no boundary the selection stands alone"
        );
    }

    #[test]
    fn a_connection_with_neither_reaches_everything_it_always_did() {
        let mut rows = vec![conn("plain")];
        stamp_access_limits(
            &mut rows,
            &selection(&[("plain", None)], &[]),
            &AttachPresent,
        );
        assert_eq!(rows[0].access_limit, None);
    }

    #[test]
    fn the_default_scope_stamps_no_access_limit_at_all() {
        // Without a scope hook no scope is stamped: selection AND boundary
        // alike are ignored, so the credential injects unscoped.
        let mut rows = vec![conn("named"), conn("by-provider")];
        let sel = selection(
            &[(
                "named",
                Some(serde_json::json!({ "repositories": ["org/a"] })),
            )],
            &[(
                "by-provider",
                serde_json::json!({ "repositories": ["org/b"] }),
            )],
        );
        stamp_access_limits(&mut rows, &sel, context::hooks::request_scope());
        assert_eq!(rows[0].access_limit, None);
        assert_eq!(rows[1].access_limit, None);
    }
}

#[cfg(test)]
mod deferred_injection_tests {
    use super::*;
    use cache::CacheStore;

    async fn store() -> Arc<dyn CacheStore> {
        cache::in_memory()
    }

    /// With a session policy the `:pool=vault` marker still comes first,
    /// and no policy makes a no-row key equal a vault one: a policy suffix
    /// is `:` then JSON, which never starts with `pool=`.
    #[tokio::test]
    async fn the_pool_marker_comes_before_the_scope_suffix() {
        let policy = serde_json::json!("pool=vault");
        let engine = PolicyEngine::test_stub();
        let with_policy = github_conn(&engine, Some(policy.clone())).await;
        let key_for = |vault_only: bool| {
            let c = db::AppConnectionRow {
                vault_only,
                ..with_policy.clone()
            };
            injection_cache_key("org_1", "ws_1", &c, "api.github.com")
        };
        let (vault, legacy) = (key_for(true), key_for(false));
        assert_eq!(
            vault,
            format!("app_injection:v5:org_1:ws_1:c-gh:api.github.com:pool=vault:{policy}")
        );
        assert_eq!(
            legacy,
            format!("app_injection:v5:org_1:ws_1:c-gh:api.github.com:{policy}")
        );
        let bare = db::AppConnectionRow {
            vault_only: true,
            ..github_conn(&engine, None).await
        };
        assert_ne!(
            legacy,
            injection_cache_key("org_1", "ws_1", &bare, "api.github.com")
        );
    }

    /// A GitHub App connection carrying real (test-key) encrypted credentials:
    /// the deferral decision happens after decryption, because the decrypted
    /// payload is what the deferred mint will consume.
    async fn github_conn(
        engine: &PolicyEngine,
        access_limit: Option<serde_json::Value>,
    ) -> db::AppConnectionRow {
        let creds = engine
            .crypto
            .encrypt(
                &serde_json::json!({
                    "type": "github_app",
                    "app_id": "1",
                    "installation_id": "2",
                    "private_key": "k",
                    "expires_at": 0,
                })
                .to_string(),
                &crypto::owners::APP_CONNECTION_CREDENTIALS.owner("org_1", "c-gh"),
            )
            .await
            .expect("encrypt test credentials");
        db::AppConnectionRow {
            id: "c-gh".into(),
            provider: "github-app".into(),
            scope: "workspace".into(),
            owner_org_id: "org_1".into(),
            credentials: Some(creds),
            label: Some("gh".into()),
            metadata: None,
            access_limit,
            ..Default::default()
        }
    }

    /// Only the connection's own mint can ask for a reconnect. The same
    /// permanent refusal from a narrowed mint never flags the
    /// connection (that mint answers for one policy, not for the
    /// connection), and a passing failure never does either.
    #[test]
    fn only_an_unscoped_permanent_refusal_asks_for_a_reconnect() {
        let revoked = || {
            anyhow::Error::new(apps::CredentialRevoked {
                detail: "GitHub App token exchange (404 Not Found): Integration not found".into(),
            })
        };
        assert!(reconnect_refusal(&revoked(), false).is_some());
        assert!(reconnect_refusal(&revoked(), true).is_none());
        let transient = anyhow::anyhow!("GitHub App token exchange (503 Service Unavailable)");
        assert!(reconnect_refusal(&transient, false).is_none());
        assert!(reconnect_refusal(&transient, true).is_none());
    }

    #[test]
    fn the_default_hook_asks_for_no_narrowed_token() {
        // With no private hook installed, no limit asks for a mint.
        assert!(!wants_narrowed_token(Some(&serde_json::json!({
            "repositories": ["org/a"]
        }))));
        assert!(!wants_narrowed_token(None));
    }

    /// A shared GitHub App connection stores no signing key and borrows its
    /// source's. With no reachable source (removed, disconnected, or the read
    /// fails) it must inject NOTHING: never its stored token, never a guess.
    #[tokio::test]
    async fn a_shared_github_connection_without_a_source_injects_nothing() {
        let engine = PolicyEngine::test_stub();
        let creds = serde_json::json!({
            "type": "github_app",
            "app_id": "1",
            "installation_id": "2",
            "access_token": "ghs_stored",
            "expires_at": i64::MAX,
            "repositories": ["org/a"],
        })
        .to_string();
        let conn = db::AppConnectionRow {
            id: "c-shared".into(),
            provider: "github-app".into(),
            scope: "workspace".into(),
            owner_org_id: "org_1".into(),
            credentials: None,
            label: Some("gh".into()),
            metadata: None,
            access_limit: None,
            ..Default::default()
        };
        let result = engine.resolve_access_token(&conn, &creds, "proj-1").await;
        assert!(matches!(result, Err(TokenFailure::Unavailable)));
    }

    /// A connection with no access limit mints as it always did: deferral is
    /// narrowly for the live, never-persisted scoped credential.
    #[tokio::test]
    async fn an_unscoped_connection_is_not_deferred() {
        let engine = PolicyEngine::test_stub();
        let cache = store().await;
        let conn = github_conn(&engine, None).await;

        let result = engine
            .resolve_app_injection_for_request(
                std::slice::from_ref(&conn),
                "api.github.com",
                Some("/repos/org/a"),
                None,
                "org-1",
                "proj-1",
                &*cache,
            )
            .await
            .expect("resolution");

        match result {
            AppConnectionResult::Rules { pending, .. } => {
                assert!(pending.is_empty(), "nothing to defer without a scope");
            }
            // No credentials on the row, so resolution yields nothing at all —
            // also acceptable, and equally free of pending work.
            AppConnectionResult::NoConnections => {}
            _ => panic!("expected Rules or NoConnections"),
        }
    }

    /// The fail-closed law: when a scoped credential is REQUIRED but cannot be
    /// minted, nothing is injected. The stored credential is the unrestricted
    /// one — handing it over would grant exactly the access the policy exists
    /// to withhold, and it would do so silently.
    #[tokio::test]
    async fn a_scoped_credential_that_cannot_be_minted_injects_nothing() {
        let engine = PolicyEngine::test_stub();
        let cache = store().await;
        // An empty allowlist reaches nothing; the GitHub scoper refuses to turn
        // it into a mint request (which GitHub would read as "every repo").
        let conn = github_conn(&engine, Some(serde_json::json!({ "repositories": [] }))).await;

        let materialized = engine
            .materialize_pending(
                &PendingInjection {
                    conn: conn.clone(),
                    decrypted_json: engine
                        .crypto
                        .decrypt(
                            conn.credentials.as_ref().expect("creds"),
                            &crypto::owners::APP_CONNECTION_CREDENTIALS
                                .owner(&conn.owner_org_id, &conn.id),
                        )
                        .await
                        .expect("decrypt"),
                    hostname: "api.github.com".to_string(),
                    cache_key: "app_injection:test:deny-all".to_string(),
                    organization_id: "org-1".to_string(),
                    workspace_id: "proj-1".to_string(),
                },
                &*cache,
            )
            .await;

        assert!(
            materialized == Err(TokenFailure::Unavailable),
            "no credential may be injected when the scoped mint is refused"
        );
    }

    /// A warm cache already holds the built rules, so there is nothing left to
    /// defer: the provider call happened for an earlier request.
    #[tokio::test]
    async fn a_cached_connection_never_defers() {
        let engine = PolicyEngine::test_stub();
        let cache = store().await;
        let conn = github_conn(
            &engine,
            Some(serde_json::json!({ "repositories": ["org/a"] })),
        )
        .await;
        seed_app_injection_cache(
            &cache,
            "org-1",
            "proj-1",
            &conn,
            "api.github.com",
            vec![InjectionRule {
                path_pattern: "*".to_string(),
                injections: vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: "Bearer cached".to_string().into(),
                }],
                secret: None,
                item: None,
                allow_plain_http: false,
            }],
            None,
            None,
        )
        .await;

        let result = engine
            .resolve_app_injection_for_request(
                std::slice::from_ref(&conn),
                "api.github.com",
                Some("/repos/org/a"),
                None,
                "org-1",
                "proj-1",
                &*cache,
            )
            .await
            .expect("resolution");

        match result {
            AppConnectionResult::Rules { rules, pending, .. } => {
                assert!(pending.is_empty(), "a cache hit has nothing to mint");
                assert_eq!(rules.len(), 1);
            }
            _ => panic!("expected Rules"),
        }
    }

    /// The connection's ref rides the sealed cache entry: a warm hit still
    /// names the connection the request log records.
    #[tokio::test]
    async fn a_cache_hit_keeps_the_connection_ref() {
        let engine = PolicyEngine::test_stub();
        let cache = store().await;
        let conn = github_conn(&engine, None).await;
        seed_app_injection_cache(
            &cache,
            "org-1",
            "proj-1",
            &conn,
            "api.github.com",
            vec![InjectionRule {
                path_pattern: "*".to_string(),
                injections: vec![Injection::SetHeader {
                    name: "authorization".to_string(),
                    value: "Bearer cached".to_string().into(),
                }],
                secret: None,
                item: Some(common::item_ref::ItemRef::app_connection(&conn.id)),
                allow_plain_http: false,
            }],
            None,
            None,
        )
        .await;

        let result = engine
            .resolve_app_injection_for_request(
                std::slice::from_ref(&conn),
                "api.github.com",
                Some("/user"),
                None,
                "org-1",
                "proj-1",
                &*cache,
            )
            .await
            .expect("resolution");

        let AppConnectionResult::Rules { rules, .. } = result else {
            panic!("expected Rules");
        };
        assert_eq!(
            rules[0].item,
            Some(common::item_ref::ItemRef::app_connection(&conn.id))
        );
    }
}

#[cfg(test)]
mod app_preview_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const HOST: &str = "www.googleapis.com";
    const CALENDAR: &str = "/calendar/v3/events";
    /// The calendar provider's second path on the same host.
    const CALENDAR_BATCH: &str = "/batch/calendar/v3";
    const GMAIL: &str = "/gmail/v1/users/me/messages";

    /// A store that counts every call made to it and keeps nothing.
    #[derive(Default)]
    struct CountingStore {
        calls: AtomicUsize,
    }

    impl CountingStore {
        fn touch(&self) {
            self.calls.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[async_trait::async_trait]
    impl CacheStore for CountingStore {
        async fn get_raw(&self, _key: &str) -> Option<String> {
            self.touch();
            None
        }
        async fn set_raw(&self, _key: &str, _value: &str, _ttl_secs: u64) {
            self.touch();
        }
        async fn del(&self, _key: &str) {
            self.touch();
        }
        async fn del_by_prefix(&self, _prefix: &str) {
            self.touch();
        }
        async fn incr(&self, _key: &str, _ttl_secs: u64) -> Option<u64> {
            self.touch();
            None
        }
        async fn incrby(&self, _key: &str, _amount: u64, _ttl_secs: u64) -> Option<u64> {
            self.touch();
            None
        }
    }

    /// A connection whose stored credential is not a ciphertext at all: any
    /// attempt to read it fails.
    fn conn(id: &str, provider: &str) -> db::AppConnectionRow {
        db::AppConnectionRow {
            id: id.into(),
            provider: provider.into(),
            scope: "workspace".into(),
            owner_org_id: "org_1".into(),
            credentials: Some("not a ciphertext".into()),
            ..Default::default()
        }
    }

    /// The rules the real build makes for `conn`, with a token in them.
    fn built(conn: &db::AppConnectionRow) -> Vec<InjectionRule> {
        connection_rule_shapes(conn, HOST, "real")
    }

    /// What a result decides, without its values: the kind, the serving
    /// connection, the provider and the paths of its rules.
    fn outline(result: &AppConnectionResult) -> String {
        let ids = |connections: &[ConnectionChoice]| {
            connections
                .iter()
                .map(|c| c.id.as_str())
                .collect::<Vec<_>>()
                .join(",")
        };
        match result {
            AppConnectionResult::Rules {
                rules,
                provider,
                connection_id,
                pending,
                ..
            } => {
                let mut paths: Vec<&str> = rules.iter().map(|r| r.path_pattern.as_str()).collect();
                paths.sort_unstable();
                format!(
                    "rules winner={connection_id:?} provider={provider} paths={paths:?} pending={}",
                    pending.len()
                )
            }
            AppConnectionResult::NoConnections => "none".to_string(),
            AppConnectionResult::Ambiguous { connections } => {
                format!("ambiguous {}", ids(connections))
            }
            AppConnectionResult::MultipleProviders { connections } => {
                format!("providers {}", ids(connections))
            }
            AppConnectionResult::NotFound { connections } => {
                format!("not_found {}", ids(connections))
            }
            AppConnectionResult::HostMismatch { connections } => {
                format!("host_mismatch {}", ids(connections))
            }
            AppConnectionResult::NeedsReconnect { connection } => {
                format!("needs_reconnect {}", connection.id)
            }
        }
    }

    async fn preview(
        engine: &PolicyEngine,
        connections: &[db::AppConnectionRow],
        path: &str,
        pin: Option<&str>,
        store: &dyn CacheStore,
    ) -> Result<AppConnectionResult, ConnectError> {
        engine
            .select_app_injection(
                connections,
                HOST,
                Some(path),
                pin,
                "o1",
                "p1",
                store,
                AppResolve(AppResolveKind::Preview),
            )
            .await
    }

    /// The preview makes no call to the cache at all, so it can leave no
    /// entry, and it never reads the credential: the stored one here cannot
    /// be read, and the preview still names the connection.
    #[tokio::test]
    async fn a_preview_touches_no_cache_and_reads_no_credential() {
        let engine = PolicyEngine::test_stub();
        let counting = CountingStore::default();
        let connections = [conn("c1", "google-calendar"), conn("c2", "gmail")];

        for (path, pin) in [
            (CALENDAR, None),
            (CALENDAR_BATCH, None),
            (GMAIL, None),
            (CALENDAR, Some("c1")),
            (CALENDAR, Some("gone")),
            ("/youtube/v3/videos", None),
        ] {
            let result = preview(&engine, &connections, path, pin, &counting).await;
            assert!(result.is_ok(), "{path} {pin:?}");
        }
        let one = preview(&engine, &connections[..1], CALENDAR, None, &counting)
            .await
            .expect("decides");
        assert_eq!(
            outline(&one),
            r#"rules winner=Some("c1") provider=google-calendar paths=["/batch/calendar/*", "/calendar/*"] pending=0"#
        );
        assert_eq!(counting.calls.load(Ordering::SeqCst), 0, "a cache call");

        // The same stored credential on the real path: it is read, the read
        // fails, and the connection gives nothing.
        let real = engine
            .resolve_app_injection_for_request(
                &connections[..1],
                HOST,
                Some(CALENDAR),
                None,
                "o1",
                "p1",
                &counting,
            )
            .await
            .expect("decides");
        assert_eq!(outline(&real), "none");
        assert!(
            counting.calls.load(Ordering::SeqCst) > 0,
            "the real path looks in the cache"
        );
    }

    /// No rule a preview returns carries a value.
    #[tokio::test]
    async fn a_preview_rule_carries_no_value() {
        let engine = PolicyEngine::test_stub();
        let counting = CountingStore::default();
        let result = preview(
            &engine,
            &[conn("c1", "google-calendar")],
            CALENDAR,
            None,
            &counting,
        )
        .await
        .expect("decides");
        let AppConnectionResult::Rules { rules, .. } = result else {
            panic!("expected rules");
        };
        assert!(!rules.is_empty());
        let empty = Injection::SetHeader {
            name: "authorization".to_string(),
            value: "Bearer ".to_string().into(),
        };
        for rule in &rules {
            for injection in &rule.injections {
                assert_eq!(injection, &empty);
            }
        }
    }

    /// The preview and the real resolve choose alike: same kind of answer,
    /// same serving connection. The real side reads its rules from a warm
    /// cache, as a request after the first does. The cached rules are made
    /// by the builder both sides share, so equal paths here show only that
    /// neither side drops or adds a rule.
    #[tokio::test]
    async fn a_preview_and_the_real_resolve_choose_the_same_connection() {
        let engine = PolicyEngine::test_stub();
        let cal_a = conn("c1", "google-calendar");
        let cal_b = conn("c2", "google-calendar");
        let mail = conn("c3", "gmail");
        let store = cache::in_memory();
        for c in [&cal_a, &cal_b, &mail] {
            seed_app_injection_cache(&store, "o1", "p1", c, HOST, built(c), None, None).await;
        }
        let counting = CountingStore::default();

        let one = vec![cal_a.clone()];
        let two = vec![cal_a.clone(), mail.clone()];
        let twins = vec![cal_a.clone(), cal_b.clone()];
        let three = vec![cal_a.clone(), cal_b.clone(), mail.clone()];
        let cases: [(&str, &[db::AppConnectionRow], &str, Option<&str>); 13] = [
            ("one, its path", &one, CALENDAR, None),
            ("one, its second path", &one, CALENDAR_BATCH, None),
            ("two accounts, second path", &twins, CALENDAR_BATCH, None),
            ("two providers, second path", &two, CALENDAR_BATCH, None),
            ("one, another path", &one, GMAIL, None),
            ("one, pinned off its path", &one, GMAIL, Some("c1")),
            ("two providers, calendar", &two, CALENDAR, None),
            ("two providers, mail", &two, GMAIL, None),
            ("two providers, wrong pin", &two, CALENDAR, Some("c3")),
            ("two providers, unknown pin", &two, CALENDAR, Some("gone")),
            ("two accounts, no pin", &twins, CALENDAR, None),
            ("two accounts, pinned", &twins, CALENDAR, Some("c2")),
            ("two accounts and mail, mail path", &three, GMAIL, None),
        ];
        let mut seen = std::collections::BTreeSet::new();
        for (name, connections, path, pin) in cases {
            let real = engine
                .resolve_app_injection_for_request(
                    connections,
                    HOST,
                    Some(path),
                    pin,
                    "o1",
                    "p1",
                    &*store,
                )
                .await
                .expect("the real resolve decides");
            let previewed = preview(&engine, connections, path, pin, &counting)
                .await
                .expect("the preview decides");
            assert_eq!(outline(&previewed), outline(&real), "{name}");
            seen.insert(outline(&real).split(' ').next().unwrap_or("").to_string());
        }
        // The cases reach more than one kind of answer.
        assert!(seen.contains("rules") && seen.contains("ambiguous") && seen.contains("not_found"));
        assert_eq!(counting.calls.load(Ordering::SeqCst), 0);
    }

    /// The host a host-gated connection serves is inside its credential, so
    /// a preview does not decide for it. It never answers as if it matched.
    #[tokio::test]
    async fn a_preview_does_not_decide_for_a_host_gated_connection() {
        let engine = PolicyEngine::test_stub();
        let counting = CountingStore::default();
        let result = engine
            .select_app_injection(
                &[conn("sf1", "salesforce")],
                "acme.my.salesforce.com",
                Some("/services/data/v60.0/sobjects/Opportunity"),
                None,
                "o1",
                "p1",
                &counting,
                AppResolve(AppResolveKind::Preview),
            )
            .await;
        assert!(matches!(result, Err(ConnectError::Internal(_))));
        assert_eq!(counting.calls.load(Ordering::SeqCst), 0);
    }
}

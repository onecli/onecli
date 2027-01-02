//! Policy resolution and caching for CONNECT decisions.
//!
//! Resolves what to do when the gateway receives a CONNECT request by querying
//! the database directly via SQLx. Responses are cached per (agent session,
//! host) with a configurable TTL.
//!
//! Cache keys hold ids only, never a token: a key can reach a log line or a
//! `SCAN` listing where a value never does. Each cached type's namespace
//! carries a version (`connect:v17:`), raised when the type's shape changes, so
//! a deploy reads the old entries as a clean miss instead of failing to parse
//! each one.

mod cached_rules;
pub mod check;
pub mod flush_signal;
mod github_account;
mod held_watch;
mod open_watch;
pub use held_watch::Stopped;
pub(crate) use open_watch::Allowed;
pub mod sealed;

use std::borrow::Cow;
use std::sync::Arc;

use tracing::{debug, info, warn};

use cache::CacheStore;
use common::service_ref::{ServiceKind, ServiceRef};
use context::credentials::{self, Family, PepperMatch};
use crypto::owners;
use inject::secret_inject;
use inject::settled_path::settled;
use inject::{Injection, InjectionRule, Secret};

/// How long to cache resolved connect responses before re-checking.
const CACHE_TTL_SECS: u64 = 60;

/// How long to cache a connect response that skipped a key whose value
/// could not be read ([`ConnectResponse::credential_skipped`], or an LLM key
/// marked [`inject::llm_choice::LlmKey::unavailable`]). A secret
/// manager out of reach for a moment (an outage at the provider, a slow
/// answer that ended after a reconnect) must not keep the host
/// without its key for a whole [`CACHE_TTL_SECS`]: a flush cannot reach an
/// answer that was still being resolved when it ran. The source service's
/// own cache keeps the secret manager from being asked on every request.
const SKIPPED_CACHE_TTL_SECS: u64 = 5;

/// How long `response` stays cached.
fn connect_ttl(response: &ConnectResponse) -> u64 {
    let llm_key_unread = response
        .injection_rules
        .iter()
        .any(|rule| rule.llm.as_ref().is_some_and(|key| key.unavailable));
    if response.credential_skipped || llm_key_unread {
        SKIPPED_CACHE_TTL_SECS
    } else {
        CACHE_TTL_SECS
    }
}

/// A stored hash no token has, compared when a token id finds no session.
const NO_SESSION_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// How long an ended session's token is refused from memory, with no query.
/// An ended session never works again.
const ENDED_MEMO_TTL: std::time::Duration = std::time::Duration::from_secs(60);
/// The same for a session that ran out. Short, because a person can give
/// it more time: the gateway that takes the vault's flush forgets it at once
/// ([`forget_stopped_sessions_of`]), and another gateway of the same
/// deployment within these seconds.
const RUN_OUT_MEMO_TTL: std::time::Duration = std::time::Duration::from_secs(5);
/// The most ended sessions remembered. A full memo is emptied.
const STOPPED_MEMO_MAX: usize = 10_000;

/// A session that ended or ran out, as [`STOPPED_SESSIONS`] keeps it.
#[derive(Clone)]
struct StoppedSession {
    /// The stored hash, so a hit still compares the secret.
    hash: String,
    /// Its vault, so a flush of that vault forgets it and no other does.
    vault_id: String,
    /// Until when it is kept.
    until: std::time::Instant,
}

/// Sessions that ended or ran out, by token id. An agent that keeps calling after its session stopped is
/// answered from here, so it costs the database one pair of queries per
/// token each [`ENDED_MEMO_TTL`] or [`RUN_OUT_MEMO_TTL`], not a pair a
/// call. Only a token whose secret checked out puts an entry in, so a
/// guesser cannot fill it, and a hit still compares the secret.
static STOPPED_SESSIONS: std::sync::LazyLock<dashmap::DashMap<String, StoppedSession>> =
    std::sync::LazyLock::new(dashmap::DashMap::new);

/// The version in the connect cache's namespace. Raise it when
/// [`CachedConnect`] changes shape. v1 was the unversioned `connect:` that
/// held the session's token in the key, v2 held plain injection rules, v3
/// holds them sealed, v4 carries the session's vault profile, v5
/// holds a session's connections marked as its vault's and never an
/// organization row, v6 adds each rule's service ref, v7 adds
/// each rule's and app connection's `allow_plain_http`.
/// v8 says what each entry is bound to: an old token's digest, or an agent
/// credential's id and expiry. v9: a vault-only entry may hold organization
/// rows shared with the vault, so no v8 entry is read as that answer.
/// v10 renames each app connection's limit field to `access_limit`; a v9
/// entry would read its limit as absent, so none is read here.
/// v11: an entry is an agent session's, keyed by the session's id, and holds
/// only what the session lists. No v10 entry (an agent's, with everything
/// its vault allows) is read as that answer.
/// v12: a rule may hold an `add_header_item` injection, which a v11 reader
/// cannot parse, and a v11 entry's Anthropic OAuth rule lacks its beta flag.
/// v13: an entry holds every LLM key of the session for the host, each
/// tagged with whether it is its provider's default, and no rule holds a
/// `replace_header`. A v12 reader would put every key on the request.
/// v14: each LLM key carries its rank among its provider's keys (the
/// vault's order), whether it is a subscription and its value's version, in
/// place of the default flag. A v13 entry has no rank to chain by.
/// v15: an LLM key may be held unread (`deferred`), with no credential, until
/// a request names it. A v14 reader would send a request that names it with
/// no credential instead of reading it.
/// v16: each app connection and each rule's service ref carries which of the
/// service's credentials it is. A v15 entry cannot say that its connection
/// was reconnected.
/// v17: each app connection's `access_limit` holds the connection's own
/// limit too. A v16 entry would read that limit as absent, so none is read
/// here.
const CONNECT_CACHE_VERSION: &str = "v17";

/// The version in the app injection cache's namespace. Raise it when
/// `CachedAppInjection` changes shape. v3 holds the rules sealed, v4 adds
/// each rule's service ref (so a v3 entry, without it, is never read), v5 adds
/// each rule's `allow_plain_http`. v6 drops the `:pool=vault` marker every
/// key carried: no v5 entry, which may hold a mint borrowed across vaults, is
/// read. The sign-in in a key ([`injection_cache_key`]) needed no raise: no
/// key without it is read.
const INJECTION_CACHE_VERSION: &str = "v6";

/// Every cached connect response of one workspace starts with this prefix.
/// The responses carry credential ciphertext, so anything that replaces a
/// credential drops the prefix (the server's cache flush, a refused token).
#[must_use]
pub fn connect_cache_prefix(organization_id: &str, workspace_id: &str) -> String {
    format!("connect:{CONNECT_CACHE_VERSION}:{organization_id}:{workspace_id}:")
}

/// Drops every cached connect response of one workspace, in every version's
/// namespace. What a flush runs: anything that replaces a credential, or
/// takes a service out, must reach the entries an older gateway still reads.
/// A rolling deploy runs gateways of two versions on one shared store for a
/// while, each reading its own namespace, and the older one may be any
/// version before this one (an upgrade that skips releases): one pass over
/// the store drops them all. A key of another workspace never holds this
/// one's ids after its version, so it stays.
///
/// An answer still being resolved is not in the store yet, so the flush first
/// leaves its mark ([`flush_mark_key`]): whoever stores that answer finds the
/// mark moved and takes it back ([`resolve_and_store`]).
pub async fn drop_connect_cache(cache: &dyn CacheStore, organization_id: &str, workspace_id: &str) {
    cache
        .set_raw(
            &flush_mark_key(organization_id, workspace_id),
            &uuid::Uuid::new_v4().to_string(),
            FLUSH_MARK_TTL_SECS,
        )
        .await;
    cache
        .del_by_parts("connect:", &format!(":{organization_id}:{workspace_id}:"))
        .await;
}

/// How long a flush's mark stays: longer than any resolve takes.
const FLUSH_MARK_TTL_SECS: u64 = 600;

/// Where the last flush of one workspace's connect cache left its mark, a
/// new value each time. Outside the `connect:` namespace, which a flush
/// drops.
fn flush_mark_key(organization_id: &str, workspace_id: &str) -> String {
    format!("connect_flush:{organization_id}:{workspace_id}")
}

/// The cache key of one agent session's connect response for one host. It
/// names the session by its id. Never a token.
#[must_use]
pub fn connect_cache_key(
    organization_id: &str,
    workspace_id: &str,
    session_id: &str,
    hostname: &str,
) -> String {
    format!(
        "{}{session_id}:{hostname}",
        connect_cache_prefix(organization_id, workspace_id)
    )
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

/// The injection-rule cache key of `conn` on `hostname`: the sign-in its
/// credential belongs to, the host, then the session policy suffix
/// (`:{json}`) when the connection has one. With the sign-in in it, rules
/// that a request in flight caches after a reconnect are found by nobody who
/// resolves the new account.
fn injection_cache_key(
    organization_id: &str,
    workspace_id: &str,
    conn: &db::AppConnectionRow,
    hostname: &str,
) -> String {
    let policy_suffix = conn
        .access_limit
        .as_ref()
        .map(|sp| format!(":{sp}"))
        .unwrap_or_default();
    format!(
        "{}{}:{hostname}{policy_suffix}",
        connection_injection_cache_prefix(organization_id, workspace_id, &conn.id),
        conn.account_version,
    )
}

/// Header name for per-request app connection disambiguation (request).
pub const SERVICE_ID_HEADER: &str = "x-onecli-service-id";
/// Header name for listing available connections (response).
pub const SERVICES_HEADER: &str = "x-onecli-services";

/// Response header the gateway adds (to the agent, never upstream) when a
/// selected secret for the host could not be produced and the request went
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

/// What the session may have injected: what the vault's rules pick, kept
/// only where the session lists it (`agent_session_access`). The one place
/// a selection is made for a session, for a real connect and for a check.
/// A list that cannot be read refuses the connect: it is never read as
/// "everything".
pub(crate) async fn session_selection(
    engine: &PolicyEngine,
    session: &db::SessionRow,
    rules: &db::PolicyV2Rules,
) -> Result<db::InjectSelection, ConnectError> {
    let listed = db::find_session_services(&engine.pool, &session.organization_id, &session.id)
        .await
        .map_err(db_err)?;
    Ok(
        policy_engine::derive_inject_selection(rules, context::hooks::request_scope())
            .in_session(listed),
    )
}

/// A live session by its id, inside one organization, for a caller that
/// holds no token of the session's (the API's check). The same session a
/// CONNECT would accept: not ended, not expired, and its starter may use
/// its vault right now. Anything else is `None`, the answer for a session
/// that is not there.
pub async fn live_session_by_id(
    pool: &sqlx::PgPool,
    organization_id: &str,
    session_id: &str,
) -> anyhow::Result<Option<db::SessionRow>> {
    Ok(
        match session_now(pool, organization_id, session_id).await? {
            SessionNow::Live(session) => Some(*session),
            SessionNow::Paused | SessionNow::Over => None,
        },
    )
}

/// What a session is right now, asked of the database.
pub enum SessionNow {
    /// A CONNECT would accept it.
    Live(Box<db::SessionRow>),
    /// Not ended and not run out, and its starter cannot use its vault now.
    /// It works again when its starter can.
    Paused,
    /// Ended, run out, or not there.
    Over,
}

/// A session by its id, inside one organization: live, paused or over.
pub async fn session_now(
    pool: &sqlx::PgPool,
    organization_id: &str,
    session_id: &str,
) -> anyhow::Result<SessionNow> {
    let Some(session) =
        db::find_session_by_id_in_organization(pool, organization_id, session_id).await?
    else {
        return Ok(SessionNow::Over);
    };
    Ok(match usable(pool, &session).await? {
        Usable::Yes => SessionNow::Live(Box::new(session)),
        Usable::StarterMayNot => SessionNow::Paused,
        Usable::Broken(_) => SessionNow::Over,
    })
}

/// Whether a session that is not ended and not run out may be used now.
enum Usable {
    Yes,
    /// Its starter cannot use its vault now.
    StarterMayNot,
    /// Its vault has no working profile link.
    Broken(db::BrokenLink),
}

/// The one test of a found session, for a CONNECT and for a lookup by id:
/// its starter may use its vault, and its vault has a working profile link.
async fn usable(pool: &sqlx::PgPool, session: &db::SessionRow) -> anyhow::Result<Usable> {
    // Every session works only while its starter may use its vault.
    if !context::auth::starter_may_use_vault(pool, session).await? {
        return Ok(Usable::StarterMayNot);
    }
    // A vault with no profile, or a broken profile link, fails closed: never
    // a resolved connect whose rules could still allow.
    Ok(match session.access() {
        db::SessionAccess::Profile(_) => Usable::Yes,
        db::SessionAccess::Broken(reason) => Usable::Broken(reason),
    })
}

/// Forget the remembered stopped sessions of one vault. Called when the
/// vault's cache is flushed, which the API does after it gives a session
/// more time: the session then works on its next call, not some seconds
/// later. Another vault's flush leaves them, so a busy deployment keeps its
/// memory.
pub fn forget_stopped_sessions_of(vault_id: &str) {
    STOPPED_SESSIONS.retain(|_, stopped| stopped.vault_id != vault_id);
}

/// Test-only: remember `token_id` as a stopped session of `vault_id` for a
/// minute.
#[cfg(test)]
pub(crate) fn remember_stopped_in_a_test(token_id: &str, vault_id: &str) {
    STOPPED_SESSIONS.insert(
        token_id.to_string(),
        StoppedSession {
            hash: "hash".to_string(),
            vault_id: vault_id.to_string(),
            until: std::time::Instant::now() + std::time::Duration::from_secs(60),
        },
    );
}

/// Forget every remembered stopped session: for when flushes may have been
/// lost and no vault can be named.
pub fn forget_stopped_sessions() {
    STOPPED_SESSIONS.clear();
}

/// Held by a test for as long as it counts on what the stopped-session
/// memory holds. The memory is one per process and tests run side by side:
/// without this, one test's flush empties the entry another is reading.
#[cfg(test)]
pub(crate) static STOPPED_SESSIONS_IN_A_TEST: tokio::sync::Mutex<()> =
    tokio::sync::Mutex::const_new(());

/// Completes when the session of an open WebSocket or tunnel can no longer
/// be used, and says why: over (ended, run out) or paused (its starter
/// cannot use the vault now). Such a connection can stay open for hours, so
/// its watch does not ask on a short tick. It reads when it starts, at the
/// session's end date, when the vault is flushed in this process
/// ([`vault_flushed`]), and once a minute ([`open_watch`], which says what
/// a failed read does). Every connection of one session shares one watch.
pub async fn open_connection_stopped(
    pool: &sqlx::PgPool,
    organization_id: &str,
    vault_id: &str,
    session_id: &str,
) -> Stopped {
    let (pool, organization_id, session_id) = (
        pool.clone(),
        organization_id.to_string(),
        session_id.to_string(),
    );
    let key = held_watch::key(&organization_id, &session_id);
    let read = move || {
        let (pool, organization_id, session_id) =
            (pool.clone(), organization_id.clone(), session_id.clone());
        async move {
            match session_now(&pool, &organization_id, &session_id).await {
                Ok(SessionNow::Live(session)) => open_watch::Read::Live {
                    ends_in: session.expires_at_ms.map(time_left_to),
                },
                Ok(SessionNow::Paused) => open_watch::Read::Stopped(Stopped::Paused),
                Ok(SessionNow::Over) => open_watch::Read::Stopped(Stopped::Over),
                Err(error) => {
                    warn!(session_id = %session_id, error = %error, "an open connection's session could not be read");
                    open_watch::Read::Failed
                }
            }
        }
    };
    open_watch::stopped(&open_watch::OPEN, key, vault_id.to_string(), read).await
}

/// The time from now to `at_ms` (milliseconds since the epoch), zero when
/// it has passed.
fn time_left_to(at_ms: i64) -> std::time::Duration {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| {
            i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
        });
    std::time::Duration::from_millis(u64::try_from(at_ms.saturating_sub(now_ms)).unwrap_or(0))
}

/// A vault's cache was flushed in this process, by the door or by the
/// signal from another gateway. What a flush means for what is already
/// open: the vault's sessions with a WebSocket or a tunnel open are read
/// again now.
pub fn vault_flushed(vault_id: &str) {
    open_watch::OPEN.vault_flushed(vault_id);
}

/// The flush subscription was reopened, so flushes may have been lost:
/// every session with a WebSocket or a tunnel open is read again, spread
/// over ten seconds.
pub fn flushes_may_be_lost() {
    open_watch::OPEN.flushes_may_be_lost();
}

/// What an open WebSocket's upgrade was let through with, owned, so it can
/// be decided again for as long as the socket is open.
pub struct OpenCall {
    pub proxy_ctx: Arc<context::ProxyContext>,
    /// The host the rules match: before any rewrite, without the port.
    pub policy_host: String,
    pub path: String,
    pub has_injections: bool,
    pub is_llm_host: bool,
    pub winning_connection_id: Option<String>,
    pub injected_secret_ids: Vec<String>,
    /// The limit of the winning connection when the upgrade was let through.
    pub access_limit: Option<serde_json::Value>,
    /// Where the upgrade went, and its headers, for that limit's check.
    pub host: String,
    pub headers: hyper::HeaderMap,
}

impl OpenCall {
    /// The upgrade as a call to decide again: a GET, as it was decided.
    fn as_held(&self) -> HeldRequest<'_> {
        HeldRequest {
            proxy_ctx: &self.proxy_ctx,
            policy_host: &self.policy_host,
            method: "GET",
            path: &self.path,
            body: policy::ConditionBody::None,
            has_injections: self.has_injections,
            is_llm_host: self.is_llm_host,
            winning_connection_id: self.winning_connection_id.as_deref(),
            injected_secret_ids: &self.injected_secret_ids,
            approved_with: &[],
            limited: HeldLimit {
                limit: self.access_limit.as_ref(),
                host: &self.host,
                headers: Some(&self.headers),
                body: None,
            },
        }
    }
}

/// Completes when an open WebSocket's upgrade would no longer be let
/// through with the services it carries: one of them was taken out of the
/// session, deleted, turned off or set to never, or the rules or
/// permissions now block it or ask for approval. A WebSocket cannot wait
/// for an approval, so a rule that asks refuses it, as it refuses a new
/// upgrade.
///
/// Checked when the socket opens, when its vault is flushed in this process
/// (the API flushes after each such change), after flushes may have been
/// lost, and once a minute for a change nobody told this process about
/// (`open_watch::no_longer_allowed`). The answer is the one a new upgrade
/// would get now, read through the same cache: a flush has just emptied
/// it, so the first check after one reads the database.
///
/// A session that is over or paused is not this check's to answer: the
/// session's own watch closes the socket with its own word
/// ([`open_connection_stopped`]). A socket without a whole identity has no
/// session to check, so this never completes for one.
pub async fn open_call_no_longer_allowed(
    engine: Arc<PolicyEngine>,
    cache: Arc<dyn CacheStore>,
    call: OpenCall,
) {
    let (Some(organization_id), Some(vault_id), Some(session_id)) = (
        call.proxy_ctx.organization_id.as_deref(),
        call.proxy_ctx.workspace_id.as_deref(),
        call.proxy_ctx.session_id.as_deref(),
    ) else {
        return std::future::pending().await;
    };
    // The socket's own moment in a spread: its session, host and path.
    let key = format!(
        "{organization_id}\0{session_id}\0{}\0{}",
        call.policy_host, call.path
    );
    let check = || open_call_check(&engine, &*cache, &call);
    open_watch::no_longer_allowed(&open_watch::OPEN, vault_id, &key, check).await;
}

/// One check of an open WebSocket's upgrade: whether a new one would be let
/// through now with the services it carries, read as a new one is.
pub(crate) async fn open_call_check(
    engine: &PolicyEngine,
    cache: &dyn CacheStore,
    call: &OpenCall,
) -> Allowed {
    let (Some(organization_id), Some(vault_id), Some(session_id)) = (
        call.proxy_ctx.organization_id.as_deref(),
        call.proxy_ctx.workspace_id.as_deref(),
        call.proxy_ctx.session_id.as_deref(),
    ) else {
        return Allowed::Unknown;
    };
    // Its keys are read, so one that can no longer be read refuses it.
    let named: Vec<&str> = call
        .injected_secret_ids
        .iter()
        .map(String::as_str)
        .collect();
    let now = resolve_from_cache_naming(
        CachedSession {
            organization_id,
            workspace_id: vault_id,
            session_id,
            token: &call.proxy_ctx.session_token,
        },
        &call.policy_host,
        engine,
        cache,
        &named,
    )
    .await;
    match now {
        Ok(now) => {
            let held = call.as_held();
            if still_allowed(&now, &held, Approved::No) && within_limit_now(&now, &held).await {
                Allowed::Yes
            } else {
                Allowed::No
            }
        }
        // The session's own watch says over or paused.
        Err(
            ConnectError::StoppedSession | ConnectError::InvalidToken | ConnectError::PausedSession,
        ) => Allowed::Unknown,
        Err(ConnectError::Internal(error)) => {
            warn!(session_id = %session_id, error = %format_args!("{error:#}"), "an open WebSocket's services could not be checked");
            Allowed::Unknown
        }
    }
}

/// Completes when the session of a held request can no longer be used, and
/// says why: over (ended, run out) or paused (its starter cannot use the
/// vault now). A request must not wait for an approval its session can no
/// longer use. A failed read is not an answer: it asks again.
///
/// Every held request of one session shares one watch ([`held_watch`]), so
/// the database is asked once a tick for the session, however many of its
/// requests are held.
pub async fn session_stopped(
    pool: &sqlx::PgPool,
    organization_id: &str,
    session_id: &str,
) -> Stopped {
    let (pool, organization_id, session_id) = (
        pool.clone(),
        organization_id.to_string(),
        session_id.to_string(),
    );
    let key = held_watch::key(&organization_id, &session_id);
    held_watch::stopped(&held_watch::WATCHES, key, move || {
        let (pool, organization_id, session_id) =
            (pool.clone(), organization_id.clone(), session_id.clone());
        async move {
            match session_now(&pool, &organization_id, &session_id).await {
                Ok(SessionNow::Over) => Some(Stopped::Over),
                Ok(SessionNow::Paused) => Some(Stopped::Paused),
                Ok(SessionNow::Live(_)) | Err(_) => None,
            }
        }
    })
    .await
}

/// What a held request finds when its approval arrives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Release {
    /// Everything it was held with still holds: it may go out.
    Go,
    /// Its session is over.
    SessionOver,
    /// Its session is paused: its starter cannot use the vault now.
    SessionPaused,
    /// The session no longer lists a service the request carries, that
    /// service was reconnected or its key replaced, or the vault's
    /// permissions no longer let the request out.
    NoLongerAllowed,
    /// The question could not be answered. Nothing goes out.
    Unavailable,
}

/// Decides whether an approved request may go out. The request path is given
/// one, so a test of what follows an approval gives its own and the real one
/// has no door in it.
#[async_trait::async_trait]
pub trait ReleaseCheck: Send + Sync {
    async fn release(&self, engine: &PolicyEngine, held: &HeldRequest<'_>) -> Release;
}

/// The release check every build runs: [`release_check`], against the
/// database.
pub struct FromDatabase;

#[async_trait::async_trait]
impl ReleaseCheck for FromDatabase {
    async fn release(&self, engine: &PolicyEngine, held: &HeldRequest<'_>) -> Release {
        release_check(engine, held).await
    }
}

/// What a call was decided with, to be decided again: a held request at
/// its release, an open WebSocket's upgrade while the socket stays open.
pub struct HeldRequest<'a> {
    pub proxy_ctx: &'a context::ProxyContext,
    pub policy_host: &'a str,
    pub method: &'a str,
    pub path: &'a str,
    /// The body the call was decided with, as the gateway buffered it
    /// (`None` when it read none, as for a WebSocket upgrade). A rule that
    /// reads the body (a Git LFS or GraphQL tool, a body condition) must
    /// decide again on the same body: decided on none, an approved LFS
    /// download reads as an upload.
    pub body: policy::ConditionBody<'a>,
    pub has_injections: bool,
    pub is_llm_host: bool,
    pub winning_connection_id: Option<&'a str>,
    pub injected_secret_ids: &'a [String],
    /// The services the call carries, each at the version of the credential
    /// it waited with ([`ServiceRef::version`]). Read at a release only: a
    /// person approved the call for that credential, and it is the one that
    /// goes out. Empty for an open WebSocket, which nobody approved.
    pub approved_with: &'a [ServiceRef],
    pub limited: HeldLimit<'a>,
}

/// The access limit a call was decided with, and what else that check reads
/// of the call. The default is a call whose connection had no limit.
#[derive(Default)]
pub struct HeldLimit<'a> {
    /// The winning connection's limit at that moment.
    pub limit: Option<&'a serde_json::Value>,
    /// The host the call goes to.
    pub host: &'a str,
    /// Its headers, the credential's included.
    pub headers: Option<&'a hyper::HeaderMap>,
    /// Its whole body, when nothing read it before the call waited
    /// ([`HeldRequest::body`] has it otherwise).
    pub body: Option<&'a [u8]>,
}

/// Ask again, as for a new request and from the database, never the cache,
/// whether an approved request may still go out: an approval answers "may
/// this call run", not "is this session still allowed to make it". The
/// session must be live, every service the request carries must still be
/// one the session may use and have the credential it had when the call
/// began to wait, the rules must not refuse it now, and it must be inside
/// what its connection may reach now.
pub async fn release_check(engine: &PolicyEngine, held: &HeldRequest<'_>) -> Release {
    let (Some(organization_id), Some(session_id)) = (
        held.proxy_ctx.organization_id.as_deref(),
        held.proxy_ctx.session_id.as_deref(),
    ) else {
        return Release::Unavailable;
    };
    let session = match session_now(&engine.pool, organization_id, session_id).await {
        Ok(SessionNow::Live(session)) => *session,
        Ok(SessionNow::Over) => return Release::SessionOver,
        Ok(SessionNow::Paused) => return Release::SessionPaused,
        Err(error) => {
            warn!(session_id = %session_id, error = %error, "release check: session lookup failed");
            return Release::Unavailable;
        }
    };
    // The keys the call goes out with are read, so one that can no longer
    // be read refuses it, a key read only when named included.
    let named: Vec<&str> = held
        .injected_secret_ids
        .iter()
        .map(String::as_str)
        .collect();
    let now = match engine
        .resolve_naming(&session, held.policy_host, &named)
        .await
    {
        Ok(now) => now,
        Err(ConnectError::StoppedSession | ConnectError::InvalidToken) => {
            return Release::SessionOver
        }
        Err(ConnectError::PausedSession) => return Release::SessionPaused,
        Err(ConnectError::Internal(error)) => {
            warn!(session_id = %session_id, error = %format_args!("{error:#}"), "release check: resolution failed");
            return Release::Unavailable;
        }
    };
    // A request that still needs an approval goes, because the approval is
    // what it was held for.
    if same_credentials(&now, held)
        && still_allowed(&now, held, Approved::Yes)
        && within_limit_now(&now, held).await
    {
        Release::Go
    } else {
        Release::NoLongerAllowed
    }
}

/// Whether every service a call carries on `path` (`secret_ids`, and the
/// app connection `winning_connection_id`) is still one the session may use
/// under `now`, what it resolves to at this moment: still listed, not
/// deleted, not set to never, and read. For a call decided earlier and sent
/// only now: an approved one at its release, a refused one moving to its
/// next LLM key (`llm_chain`).
#[must_use]
pub fn still_carried(
    now: &ConnectResponse,
    path: &str,
    secret_ids: &[String],
    winning_connection_id: Option<&str>,
) -> bool {
    let secrets_now = inject::secret_ids_on_path(&now.injection_rules, path);
    // An LLM key whose value cannot be read now carries nothing, as a
    // secret that is not an LLM key and cannot be read is absent. So does
    // one left unread: the call's keys are named, so a carried key is read,
    // and one that was not is not known to be readable.
    let unread: Vec<&str> = inject::llm_choice::llm_keys(&now.injection_rules)
        .into_iter()
        .filter(|key| key.unread())
        .map(|key| key.id.as_str())
        .collect();
    secret_ids
        .iter()
        .all(|id| secrets_now.contains(id) && !unread.contains(&id.as_str()))
        && winning_connection_id.is_none_or(|id| now.app_connections.iter().any(|c| c.id == id))
}

/// Whether every service an approved call carries still has the credential
/// the call waited with. A person who reconnects an app or gives a key a new
/// value keeps the service and its id, and may have put another account
/// behind it: the call would go out as the account of before. A token
/// refresh moves no version. The same rule as a kept call's
/// (`kept::Decided`).
fn same_credentials(now: &ConnectResponse, held: &HeldRequest<'_>) -> bool {
    let secrets_now = inject::secrets_on_path(&now.injection_rules, held.path);
    held.approved_with.iter().all(|service| match service.kind {
        ServiceKind::Secret => secrets_now.contains(&service),
        ServiceKind::AppConnection => now
            .app_connections
            .iter()
            .any(|row| row.id == service.id && row.account_version == service.version),
    })
}

/// Whether a person approved the call being decided again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Approved {
    /// A held request at its release: a rule that asks lets it go.
    Yes,
    /// An open WebSocket: a rule that asks refuses it.
    No,
}

/// Whether a call decided earlier may still go out under `now`, what the
/// session resolves to at this moment: every service the call carries must
/// still be one the session may use (still listed, not deleted, not set to
/// never), and the rules must not refuse it.
fn still_allowed(now: &ConnectResponse, held: &HeldRequest<'_>, approved: Approved) -> bool {
    if !still_carried(
        now,
        held.path,
        held.injected_secret_ids,
        held.winning_connection_id,
    ) {
        return false;
    }
    let (decision, _) = policy_engine::preview_with_body(
        held.proxy_ctx,
        held.policy_host,
        held.method,
        held.path,
        held.body,
        held.has_injections,
        held.is_llm_host,
        held.winning_connection_id,
        held.injected_secret_ids,
        &now.policy_rules_v2,
    );
    // Every decision is named: one added later does not compile here until
    // someone says whether it lets the call go.
    match decision {
        policy_engine::PreviewDecision::Blocked { .. }
        | policy_engine::PreviewDecision::BlockedByDefault => false,
        policy_engine::PreviewDecision::Allow
        | policy_engine::PreviewDecision::AllowWithinLimit { .. } => true,
        policy_engine::PreviewDecision::NeedsApproval { .. } => approved == Approved::Yes,
    }
}

/// Whether a call decided earlier is inside what its connection may reach
/// now. The limit can change while the call waits: a person takes a calendar
/// out of it, or an organization's rule narrows it.
async fn within_limit_now(now: &ConnectResponse, held: &HeldRequest<'_>) -> bool {
    let carried = held
        .winning_connection_id
        .and_then(|id| now.app_connections.iter().find(|c| c.id == id));
    match carried {
        Some(conn) => within_limit(context::hooks::request_scope(), conn, held).await,
        // No connection's credential, or one that is gone, which
        // `still_carried` refuses.
        None => true,
    }
}

/// [`within_limit_now`] for the connection the call carries, as it is now.
async fn within_limit(
    scope: &dyn context::hooks::RequestScope,
    conn: &db::AppConnectionRow,
    held: &HeldRequest<'_>,
) -> bool {
    let limit = conn.access_limit.as_ref();
    // Checked against this very limit before it waited, or nothing to check.
    if limit.is_none() || limit == held.limited.limit {
        return true;
    }
    // A limit that is kept by a narrowed token is not in the token this call
    // already carries.
    if scope.allows_nothing(limit) || !scope.checks_each_request(&conn.provider) {
        return false;
    }
    // Allowed on the word of a check made under the limit of before.
    if scope.relies_on_an_earlier_check(held.limited.host, held.path) {
        return false;
    }
    let none = hyper::HeaderMap::new();
    let request = context::hooks::ScopedRequest {
        host: held.limited.host,
        method: held.method,
        path: held.path,
        headers: held.limited.headers.unwrap_or(&none),
        body: held.body.bytes().or(held.limited.body),
    };
    scope.check(limit, &request).await.is_none()
}

/// The organization services shared with the session's vault, from the build's
/// `SharedServices` hook. Read while the connect resolves, so a cached answer
/// carries them and a request never reads them. An error fails the connect
/// closed, with the vault's id in the log and nothing else.
async fn shared_with_vault(
    pool: &sqlx::PgPool,
    session: &db::SessionRow,
) -> Result<db::SharedServices, ConnectError> {
    context::hooks::shared_services()
        .load(pool, &session.organization_id, &session.workspace_id)
        .await
        .map_err(|e| {
            tracing::warn!(vault_id = %session.workspace_id, "shared services could not be read");
            db_err(e)
        })
}

/// The tier label for the session's organization. Requests and checks both ask
/// here, so they pass the meter the same label.
pub(crate) async fn usage_tier(
    meter: &dyn context::hooks::UsageMeter,
    session: &db::SessionRow,
) -> String {
    meter.usage_tier(&session.organization_id).await
}

// ── Data types ──────────────────────────────────────────────────────────

/// What the vault holds for a host that the session cannot use. The answer
/// (`not_in_session`) names the service, so the agent can ask for it by id.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutOfSession {
    /// A secret that would inject on the host: its id.
    Secret(String),
    /// Connected accounts of the host's apps exist. Holds the apps the
    /// session could be given (each an [`UnlistedApp`]). An empty list (every
    /// account already usable, or waiting on a reconnect) still means the
    /// host is credentialed.
    AppConnections(Vec<UnlistedApp>),
}

/// An app the session could use by being given one of its accounts: a
/// connected account of `provider` in the vault that the session does not
/// list and that needs no reconnect. One entry per app, naming its first account
/// by id and never by label.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct UnlistedApp {
    pub provider: String,
    pub service_id: String,
}

/// The apps among `connections` the session could be given, in the order
/// their first account was connected (see [`UnlistedApp`]).
fn unlisted_apps(
    connections: &[db::GuidanceConnectionRow],
    selection: &db::InjectSelection,
) -> Vec<UnlistedApp> {
    let mut unlisted: Vec<UnlistedApp> = Vec::new();
    // Listed is the test, not selected: asking again for an account the
    // session already lists would change nothing.
    let usable = connections
        .iter()
        .filter(|c| !c.reauth_required && !selection.session().app_connection_ids.contains(&c.id));
    for c in usable {
        if !unlisted.iter().any(|app| app.provider == c.provider) {
            unlisted.push(UnlistedApp {
                provider: c.provider.clone(),
                service_id: c.id.clone(),
            });
        }
    }
    unlisted
}

/// The unlisted app an uncredentialed auth failure on `hostname` + `path` is
/// about, if any: one of the apps that serves that request, so an account of
/// another app sharing the host (Calendar, for a Gmail path) is never offered.
#[must_use]
pub(crate) fn unlisted_app_for<'a>(
    unlisted: &'a [UnlistedApp],
    hostname: &str,
    path: &str,
) -> Option<&'a UnlistedApp> {
    unlisted
        .iter()
        .find(|app| apps::provider_explains(&app.provider, hostname, path))
}

/// The secret half of [`PolicyEngineExt::unused`]'s `not_in_session`: the id of the
/// secret in `secrets` that would inject on `hostname`. Same predicate as
/// injection (`secret_injects_on_host`), so a host no secret would ever inject
/// on (e.g. auth.openai.com) can't surface as a bogus `not_in_session`.
/// When one host has both, the custom secret wins over an LLM key: it was
/// scoped to this host on purpose, while a key's host follows from its type.
/// A secret the session already lists is never named: asking for it again
/// would change nothing.
fn out_of_session_secret(
    secrets: &[db::SecretRow],
    hostname: &str,
    session: &db::SessionServices,
) -> Option<String> {
    secrets
        .iter()
        .filter(|s| !session.secret_ids.contains(&s.id))
        .filter(|s| {
            secret_inject::secret_injects_on_host(
                &s.type_,
                &s.host_pattern,
                s.metadata.as_ref(),
                hostname,
            )
        })
        .max_by_key(|s| s.type_ == "generic")
        .map(|s| s.id.clone())
}

/// Why a service the session lists gives it nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Withholding {
    /// No permission row names the service: its level was never set.
    NotSet,
    /// Permission rows name it and none allows: the whole service is at
    /// "never". Its credential is withheld. The call is not blocked.
    Never,
}

/// A service of the vault for this host that the session lists and whose
/// credential the vault's permissions withhold, so nothing is injected. The
/// answer (`permission_not_set` or `permission_never`) names it, so a person
/// is sent to its page and not to add it again.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Withheld {
    pub service_id: String,
    /// The service's app. Absent for a secret.
    pub provider: Option<String>,
    pub why: Withholding,
}

/// The `source` of a service permission rule.
const PERMISSION_SOURCE: &str = "permission";

/// Why the vault's permission rows withhold `service_id`, or `None` when
/// one of them allows it (then it is not withheld by its permission). A
/// row that allows only some tools still allows: the service is carried,
/// and its other rows refuse what they refuse.
fn withholding(rules: &db::PolicyV2Rules, service_id: &str) -> Option<Withholding> {
    let mut rows = rules
        .workspace
        .iter()
        .filter(|rule| rule.source == PERMISSION_SOURCE)
        .filter(|rule| {
            rule.targets.0.iter().any(|target| {
                target.secret_id.as_deref() == Some(service_id)
                    || target.app_connection_id.as_deref() == Some(service_id)
            })
        })
        .peekable();
    if rows.peek().is_none() {
        return Some(Withholding::NotSet);
    }
    rows.all(|rule| rule.action != "allow")
        .then_some(Withholding::Never)
}

/// The services for `hostname` that the session lists and the vault's
/// permissions withhold. A secret is judged by the predicate injection uses
/// (`secret_injects_on_host`), an account by needing no reconnect: one that
/// waits on a reconnect has its own answer.
fn withheld(
    secrets: &[db::SecretRow],
    connections: &[db::GuidanceConnectionRow],
    hostname: &str,
    selection: &db::InjectSelection,
    rules: &db::PolicyV2Rules,
) -> Vec<Withheld> {
    let secrets = secrets
        .iter()
        .filter(|s| selection.session().secret_ids.contains(&s.id))
        .filter(|s| {
            secret_inject::secret_injects_on_host(
                &s.type_,
                &s.host_pattern,
                s.metadata.as_ref(),
                hostname,
            )
        })
        .filter_map(|s| {
            Some(Withheld {
                service_id: s.id.clone(),
                provider: None,
                why: withholding(rules, &s.id)?,
            })
        });
    let accounts = connections
        .iter()
        .filter(|c| !c.reauth_required && selection.session().app_connection_ids.contains(&c.id))
        .filter_map(|c| {
            Some(Withheld {
                service_id: c.id.clone(),
                provider: Some(c.provider.clone()),
                why: withholding(rules, &c.id)?,
            })
        });
    secrets.chain(accounts).collect()
}

/// The withheld service an uncredentialed auth failure on `hostname` +
/// `path` is about. One whose permission is not set before one at never
/// (setting it is the likelier fix). Within each, a secret of the host
/// first, else an account of an app that serves that request (never an
/// account of another app sharing the host).
#[must_use]
pub(crate) fn withheld_for<'a>(
    withheld: &'a [Withheld],
    hostname: &str,
    path: &str,
) -> Option<&'a Withheld> {
    let pick = |why: Withholding| {
        let mut of_kind = withheld.iter().filter(move |s| s.why == why);
        let secret = of_kind.clone().find(|s| s.provider.is_none());
        secret.or_else(|| {
            of_kind.find(|s| {
                s.provider
                    .as_deref()
                    .is_some_and(|provider| apps::provider_explains(provider, hostname, path))
            })
        })
    };
    pick(Withholding::NotSet).or_else(|| pick(Withholding::Never))
}

/// What the vault holds for a host that gives the session nothing, and why.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Unused {
    /// The session does not list it.
    pub not_in_session: Option<OutOfSession>,
    /// The session lists it and the vault's permissions withhold it.
    pub withheld: Vec<Withheld>,
}

/// What the secret side of a CONNECT resolution produced.
#[derive(Debug)]
pub struct SecretInjections {
    pub rules: Vec<InjectionRule>,
    /// A selected secret for this host was skipped because its value could not
    /// be produced: its id (see [`ConnectResponse::credential_unavailable`]).
    pub unavailable: Option<String>,
    /// The secrets among `rules` whose value came from a source.
    pub source_values: Vec<SourceValue>,
}

/// A secret whose value came from a source, by reference: what a refused
/// request drops so the next one reads the source again
/// ([`crate::source_refresh`]). Never the value.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SourceValue {
    pub secret_id: String,
    pub vault_id: String,
    pub provider: String,
    pub source_ref: String,
    /// The generation of the vault's connection to the source
    /// ([`db::ExternalSourceGeneration`]) as it stood just before the value
    /// was read, kept for a key that may be carried into an answer built
    /// again ([`store_keeping_read_keys`]). The value is current while the
    /// row still has it: a disconnect deletes the row, a new connection
    /// writes it again. Read before the value, so a change during the read
    /// can only make the value look older than it is, never current when
    /// it is not. `None`: not kept, or not known, and never carried.
    #[serde(default)]
    pub generation: Option<i64>,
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
    pub session_id: Option<String>,
    pub session_name: Option<String>,
    /// When the session's organization ends unless a person claims it
    /// (`db::SessionRow::unclaimed_until_ms`). `None` for every organization
    /// a person has, and for a cache entry written before the field.
    #[serde(default)]
    pub unclaimed_until_ms: Option<i64>,
    /// The injected secrets whose value came from a source.
    #[serde(default)]
    pub source_values: Vec<SourceValue>,
    /// Set when the vault has a service (a secret or an app connection) for
    /// this host that the session cannot use: which one, so an upstream auth
    /// failure is answered with `not_in_session` naming it, instead of
    /// "nothing here serves this host".
    pub not_in_session: Option<OutOfSession>,
    /// The services for this host that the session lists and the vault's
    /// permissions withhold (no level set, or the whole service at never).
    /// An upstream auth failure is then answered with `permission_not_set`
    /// or `permission_never` naming one, instead of "nothing here serves
    /// this host". Read only after `not_in_session` finds nothing.
    pub withheld: Vec<Withheld>,
    /// Set when the session HAS a secret for this host but its value could
    /// not be produced (a decrypt failure, a 1Password reference that did
    /// not resolve), so nothing injected: the secret's id. An upstream auth
    /// failure is then answered with `credential_unavailable` instead of
    /// `not_in_session`: the fix is re-entering the stored value on the
    /// service's page. Secrets that are not LLM keys only: an LLM key that
    /// could not be read stays among the rules, marked, and decides this per
    /// request ([`unread_for_request`]).
    #[serde(default)]
    pub credential_unavailable: Option<String>,
    /// Set when ANY selected secret for this host was skipped because its value
    /// could not be produced, even when another one injected. Drives the
    /// `X-OneCLI-Credential: unavailable` response header and the request
    /// log's `extra_data.credential_unavailable`. A cache entry from a version
    /// without the field reads as `false`, the answer that version gave.
    /// Secrets that are not LLM keys only, as for `credential_unavailable`.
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
    #[serde(default)]
    pub reachable_apps: db::ReachableApps,
    /// On a non-injecting alias host (`apps::alias_host`, e.g.
    /// `login.salesforce.com`): the session's connections of the provider that
    /// owns the alias, credentials stripped. Never injected — they exist so a
    /// failed request can be answered with the host the connection IS bound
    /// to, instead of a generic "no credentials" nudge. Empty elsewhere.
    #[serde(default)]
    pub alias_connections: Vec<db::AppConnectionRow>,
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
        /// when a session has several same-provider connections.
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
    Ambiguous { connections: Vec<ServiceChoice> },
    /// Multiple providers match the same request path — agent must pick.
    MultipleProviders { connections: Vec<ServiceChoice> },
    /// The requested connection ID was not found — return the valid options.
    NotFound { connections: Vec<ServiceChoice> },
    /// Every connection that could serve this request is bound to a DIFFERENT
    /// host than the one requested (a host-gated provider such as Salesforce,
    /// Snowflake or JFrog: `credential_host_field`). Nothing was injected — the
    /// gate refused, exactly as before — but the caller now knows WHY, and each
    /// choice carries the host the agent should have used. Informational: the
    /// request still proceeds uncredentialed (bare-suffix providers carry
    /// legitimate public traffic), and the choices are surfaced only when it
    /// then fails in a way the mismatch explains.
    HostMismatch { connections: Vec<ServiceChoice> },
    /// The connection serving this request holds a credential its provider
    /// refused for good (`apps::CredentialRevoked`: a revoked refresh token,
    /// a GitHub App installation that is gone, a deleted key, a rotated
    /// secret): nothing can be injected until the user reconnects it. The
    /// request is answered with `service_needs_reconnect` straight away,
    /// before any policy or approval hold, because approving it could only
    /// forward a dead token.
    NeedsReconnect { connection: ServiceChoice },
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
        return Err(ConnectError::Internal(anyhow::anyhow!(
            "the host this connection serves is inside its credential"
        )));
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

/// The apps the session's vault may reach, as the build's app access hook
/// reads them. Shared by the connect resolve and the check, so both ask
/// the same hook for the same vault.
async fn reachable_apps(engine: &PolicyEngine, session: &db::SessionRow) -> db::ReachableApps {
    context::hooks::app_access()
        .load(
            &engine.pool,
            &session.organization_id,
            &session.workspace_id,
        )
        .await
}

/// The `value_source` of a pasted secret.
const INLINE: &str = "inline";

/// Where a secret's value comes from.
#[derive(Debug, PartialEq, Eq)]
enum ValueOrigin {
    /// Its stored ciphertext.
    Inline,
    /// Its own vault's source.
    Source(SourceValue),
    /// Nowhere the gateway may read: nothing is sent for it.
    Unusable(&'static str),
}

/// Where `secret`'s value comes from. Fails closed: a source value needs a
/// reference and a vault of its own (an organization-level secret has no
/// source to read), and an unknown `value_source` is never treated as
/// pasted. Whether the provider exists is the source service's to answer.
fn secret_value_origin(secret: &db::SecretRow) -> ValueOrigin {
    if secret.value_source == INLINE {
        return ValueOrigin::Inline;
    }
    match (secret.source_ref.as_deref(), secret.workspace_id.as_deref()) {
        (Some(source_ref), Some(vault_id)) => ValueOrigin::Source(SourceValue {
            secret_id: secret.id.clone(),
            vault_id: vault_id.to_string(),
            provider: secret.value_source.clone(),
            source_ref: source_ref.to_string(),
            generation: None,
        }),
        (None, _) => ValueOrigin::Unusable("no source reference"),
        (Some(_), None) => ValueOrigin::Unusable("an organization secret has no source"),
    }
}

/// A secret's value as the rules are built: read, or left for a request
/// that names it ([`read_only_when_named`]).
enum ValueRead {
    Done((Option<Secret>, Option<SourceValue>)),
    Deferred,
}

/// Whether `secret`'s value is left unread until a request names it: an
/// LLM key a request goes with only when it names it
/// ([`inject::llm_choice::LlmKey::only_when_named`]), read from a secret
/// manager, and not in `named`. A request that names no key never goes
/// with it, so it never waits on a secret manager for it. A pasted key is
/// opened from its stored value as before, and every key of a chain is
/// read: a request that names none may go with any of them.
fn read_only_when_named(
    secret: &db::SecretRow,
    llm: Option<&inject::llm_choice::LlmKey>,
    named: &[&str],
) -> bool {
    may_be_left_unread(secret, llm) && llm.is_some_and(|key| !named.contains(&key.id.as_str()))
}

/// Whether `secret` is read only for a request that names it: an LLM key a
/// request goes with only when it names it, read from a secret manager. Its
/// value, once read, may be carried into an answer built again for another
/// key ([`store_keeping_read_keys`]), so its read keeps the generation of
/// its source ([`SourceValue::generation`]).
fn may_be_left_unread(secret: &db::SecretRow, llm: Option<&inject::llm_choice::LlmKey>) -> bool {
    llm.is_some_and(inject::llm_choice::LlmKey::only_when_named)
        && matches!(secret_value_origin(secret), ValueOrigin::Source(_))
}

/// The current generation of the connection `source` is read through, as
/// [`SourceValue::generation`] holds it. `None` when the vault has no such
/// connection, or the row cannot be read.
async fn source_generation(pool: &sqlx::PgPool, source: &SourceValue) -> Option<i64> {
    match db::find_external_source_generation(pool, &source.vault_id, &source.provider).await {
        Ok(generation) => generation.map(|g| g.0),
        Err(e) => {
            warn!(
                secret_id = %source.secret_id,
                provider = %source.provider,
                error = %e,
                "source generation could not be read; the value is not carried"
            );
            None
        }
    }
}

/// The ids of the secrets among `sources` whose value is current: its
/// generation is known, and the vault's connection to its source still has
/// it ([`SourceValue::generation`]). Each connection's row is read once,
/// and locked until the transaction `conn` is in ends
/// ([`db::lock_external_source_generation`]). A row that cannot be read
/// counts as changed.
async fn lock_current_sources(
    conn: &mut sqlx::PgConnection,
    sources: &[SourceValue],
) -> std::collections::HashSet<String> {
    let mut rows: std::collections::HashMap<(&str, &str), Option<i64>> =
        std::collections::HashMap::new();
    let mut current = std::collections::HashSet::new();
    for source in sources {
        let Some(generation) = source.generation else {
            continue;
        };
        let key = (source.vault_id.as_str(), source.provider.as_str());
        let now = match rows.get(&key) {
            Some(now) => *now,
            None => {
                let now = match db::lock_external_source_generation(
                    conn,
                    &source.vault_id,
                    &source.provider,
                )
                .await
                {
                    Ok(now) => now.map(|g| g.0),
                    Err(e) => {
                        warn!(
                            provider = %source.provider,
                            error = %e,
                            "source connection could not be locked; its keys are not carried"
                        );
                        None
                    }
                };
                rows.insert(key, now);
                now
            }
        };
        if now == Some(generation) {
            current.insert(source.secret_id.clone());
        }
    }
    current
}

/// The injection rule of one stored secret carrying `value`. Shared by the
/// real build and the check, which passes an empty value, so both have the
/// same path, slots and service. `llm` is the secret's place among the
/// session's LLM keys for the host ([`secret_inject::llm_key`]).
fn secret_injection_rule(
    secret: &db::SecretRow,
    value: &str,
    llm: Option<inject::llm_choice::LlmKey>,
) -> InjectionRule {
    InjectionRule {
        path_pattern: secret
            .path_pattern
            .as_deref()
            .map_or_else(|| "*".to_string(), |p| settled(p).into_owned()),
        injections: secret_inject::build_injections(
            &secret.type_,
            value,
            secret.injection_config.as_ref(),
            secret.metadata.as_ref(),
        ),
        // Only custom secrets are disambiguation candidates: LLM keys are
        // chosen among by `llm`.
        secret: (secret.type_ == "generic").then(|| inject::secret_choice::SecretRef {
            id: secret.id.clone(),
            name: secret.name.clone(),
            scope: secret.scope.clone(),
        }),
        llm,
        service: Some(
            common::service_ref::ServiceRef::secret(&secret.id).at(secret.current_version),
        ),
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
    let service =
        Some(common::service_ref::ServiceRef::app_connection(&conn.id).at(conn.account_version));
    let mut rules: Vec<InjectionRule> =
        apps::build_app_injection_rules(&conn.provider, hostname, token)
            .into_iter()
            .map(|(path_pattern, injections)| InjectionRule {
                path_pattern,
                injections,
                secret: None,
                llm: None,
                service: service.clone(),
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
            llm: None,
            service,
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
    /// fix it, so the request is answered with `service_needs_reconnect`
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

/// Every app connection the session's v2 allow rules select, regardless of
/// host: the shared pool behind `resolve_app_connections` (which keeps the
/// providers that inject on the host) and `resolve_alias_connections` (which
/// keeps the provider owning a non-injecting alias host).
async fn selected_app_connections(
    engine: &PolicyEngine,
    session: &db::SessionRow,
    selection: &db::InjectSelection,
) -> Result<Vec<db::AppConnectionRow>, ConnectError> {
    // A session with no rule-driven selection reaches no app connections, so
    // none is injected. As with secrets, WHICH connections a session gets
    // comes solely from its v2 allow rules.
    if !selection.picks_connections() {
        return Ok(Vec::new());
    }
    // Rule-driven: the session's allow rules name SPECIFIC connections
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
    let shared = shared_with_vault(&engine.pool, session).await?;
    let (own, linked) = tokio::join!(
        db::find_app_connections_by_workspace(&engine.pool, &session.workspace_id),
        db::find_org_app_connections_by_ids(
            &engine.pool,
            &session.organization_id,
            &shared.app_connection_ids,
        ),
    );
    let mut merged = own.map_err(db_err)?;
    merged.extend(linked.map_err(db_err)?);
    db::within_vault(
        &mut merged,
        &session.workspace_id,
        &shared.app_connection_ids,
    );
    merged.retain(|c| selection.selects_connection(&c.id, &c.provider, &c.scope));
    // Org-scoped credentials always inject; the `RequestScope` hook
    // decides what limit is stamped on them.
    stamp_access_limits(&mut merged, selection, context::hooks::request_scope());
    Ok(merged)
}

/// Stamp what each connection may reach: the overlap of its own limit (the
/// `access_limit` column, whatever a permission says), its selected scope and
/// the organization's boundary. None of them ever replaces another.
///
/// The connection's own limit is never ignored: one this build cannot read or
/// apply becomes the limit that refuses every request.
///
/// Both rule halves matter. An allow rule that NAMES a connection carries its own scope
/// (already composed with the boundary while folding); a PROVIDER-LEVEL allow rule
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
        // The default scope hook attaches nothing from a rule, so with no
        // limit of its own every per-request check short-circuits on `None`.
        let by_rules = scope.attach(selection.boundary(&c.id), selection.access_limit(&c.id));
        c.access_limit = match c.access_limit.take() {
            None => by_rules,
            Some(own) if scope.can_apply(&c.provider, &own) => {
                scope.attach(by_rules.as_ref(), Some(&own))
            }
            Some(_) => {
                warn!(connection_id = %c.id, provider = %c.provider, "the connection's access limit cannot be applied; refusing every request");
                Some(context::hooks::nothing_allowed())
            }
        };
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

/// Which session token may read a cached connect response: an
/// `oc_agent_` token, by its id, with the moment it stops. Never the secret,
/// and never a hash of it. The entry itself says it, so an entry is never
/// served to another token.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct Bound {
    token_id: String,
    expires_at_ms: Option<i64>,
}

impl Bound {
    /// The binding for a response resolved for `session`: its token's id
    /// and the moment it stops.
    fn of(session: &db::SessionRow) -> Self {
        Self {
            token_id: session.token_id.clone(),
            expires_at_ms: session.expires_at_ms,
        }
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
    if let Some(sealed) = seal_connect(crypto, slot, bound, response).await {
        cache.set_raw(slot.key, &sealed.json, sealed.ttl_secs).await;
    }
}

/// A connect response as [`store_connect`] writes it: the entry's JSON,
/// its rules sealed, and how long it lasts.
struct SealedConnect {
    json: String,
    ttl_secs: u64,
}

/// [`store_connect`] up to the write. `None`: the rules did not seal, or the
/// entry did not serialize, and nothing is cached, never plain rules.
async fn seal_connect(
    crypto: &crypto::CryptoService,
    slot: sealed::CacheSlot<'_>,
    bound: &Bound,
    response: &ConnectResponse,
) -> Option<SealedConnect> {
    let sealed_rules = match sealed::seal(crypto, slot, &response.injection_rules).await {
        Ok(sealed_rules) => sealed_rules,
        Err(e) => {
            warn!(error = ?e, "connect response not cached: rules did not seal");
            return None;
        }
    };
    let entry = CachedConnectRef {
        bound,
        response,
        sealed_rules,
    };
    match serde_json::to_string(&entry) {
        Ok(json) => Some(SealedConnect {
            json,
            ttl_secs: connect_ttl(response),
        }),
        Err(e) => {
            warn!(error = ?e.classify(), "connect response not cached: it did not serialize");
            None
        }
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
    if credentials::session_token_id(token) != Some(entry.bound.token_id.as_str()) {
        return Loaded::Miss;
    }
    if credentials::is_expired(entry.bound.expires_at_ms, now_ms) {
        return Loaded::Expired;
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
/// a session token (`token` must be one), sealed with the key of
/// [`PolicyEngine::test_stub`], for the
/// organization the key names.
#[cfg(any(test, feature = "test-support"))]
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
        &Bound {
            token_id: credentials::session_token_id(token)
                .expect("a session token")
                .to_string(),
            expires_at_ms: None,
        },
        response,
    )
    .await;
}

/// A single app connection option returned in disambiguation responses.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ServiceChoice {
    pub id: String,
    pub label: Option<String>,
    pub provider: String,
    pub display_name: Option<&'static str>,
    /// The host this connection's credential is bound to (host-gated providers
    /// only). Absent — and absent from the wire — everywhere else, so the
    /// existing 409/404 bodies and the `x-onecli-services` header are
    /// unchanged for every provider that has no host gate.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

impl ServiceChoice {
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

    /// An LLM key offered as a choice among its provider's keys. The label is
    /// the sanitized secret name, as for a custom secret.
    pub fn from_llm_key(key: &inject::llm_choice::LlmKey, host: &str) -> Self {
        Self {
            id: key.id.clone(),
            label: Some(inject::secret_choice::display_label(&key.name)),
            provider: key.provider.clone(),
            display_name: secret_inject::llm_provider_display_name(&key.provider),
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

/// `provider` value of a custom-secret [`ServiceChoice`].
pub const CUSTOM_PROVIDER: &str = "custom";

/// Per-request outcome of choosing among the custom secrets on a host.
#[derive(Debug)]
pub enum SecretSelection {
    /// The secret rules to merge, at most one custom secret per slot.
    /// `app_pin` is the pin to hand the app resolver: `None` when it named a
    /// secret. `advertised` is every custom secret that collides on a slot on
    /// this host, listed in `x-onecli-services` so the agent learns the
    /// ids before it hits a collision. `unavailable` is the LLM key left
    /// for this request whose value could not be read: the request goes
    /// without a key of its provider, and is answered as such
    /// ([`ConnectResponse::credential_unavailable`]). `llm_fallbacks` are
    /// the keys the request may move to when its own is refused
    /// (`crate::llm_chain`).
    Rules {
        rules: Vec<InjectionRule>,
        app_pin: Option<String>,
        advertised: Vec<ServiceChoice>,
        unavailable: Option<String>,
        llm_fallbacks: Vec<InjectionRule>,
    },
    /// Two or more custom secrets fill one slot and no pin chose.
    Ambiguous(Vec<ServiceChoice>),
    /// The pin names no allowed app connection or secret, and the custom
    /// secrets on this request collide, so it cannot be ignored.
    NotFound(Vec<ServiceChoice>),
}

/// The secrets on this host an agent chooses between, as connection
/// choices: the custom secrets that collide on a slot, then the LLM keys of
/// a provider with two or more.
fn secret_choices(rules: &[InjectionRule], host: &str) -> Vec<ServiceChoice> {
    inject::secret_choice::colliding_secrets(rules)
        .iter()
        .map(|s| ServiceChoice::from_secret(s, host))
        .chain(
            inject::llm_choice::choosable_llm_keys(rules)
                .into_iter()
                .map(|key| ServiceChoice::from_llm_key(key, host)),
        )
        .collect()
}

/// Choose, for this request, the LLM keys of each provider (see
/// `inject::llm_choice`; `rests` are the keys resting now) and among the
/// custom secrets that would fill the same injection slot (see
/// `inject::secret_choice`). `rules` and `app_connections` are the
/// session's already-fenced pools, so a pin can only ever select something
/// the session is allowed to use.
#[must_use]
pub fn select_secret_rules(
    rules: Vec<InjectionRule>,
    app_connections: &[db::AppConnectionRow],
    host: &str,
    request_path: Option<&str>,
    pin: Option<&str>,
    rests: &inject::llm_choice::Rests,
) -> SecretSelection {
    use inject::llm_choice::{choose_llm_keys, names_llm_key, take_unavailable, LlmChoice};
    use inject::secret_choice::{
        disambiguate_secret_rules, rules_name_secret, SecretDisambiguation,
    };

    let pin_is_secret = pin.is_some_and(|p| rules_name_secret(&rules, p));
    let pin_is_llm_key = pin.is_some_and(|p| names_llm_key(&rules, p));
    let pin_is_app = pin.is_some_and(|p| app_connections.iter().any(|c| c.id == p));
    let app_pin = pin
        .filter(|_| !pin_is_secret && !pin_is_llm_key)
        .map(str::to_string);
    let advertised = secret_choices(&rules, host);
    // A request with no path is sent to `/`.
    let path = request_path.unwrap_or("/");
    let LlmChoice {
        mut rules,
        fallbacks: llm_fallbacks,
    } = choose_llm_keys(rules, pin, path, rests);
    let unavailable = take_unavailable(&mut rules, path);
    match disambiguate_secret_rules(rules, request_path, pin.filter(|_| pin_is_secret)) {
        SecretDisambiguation::Resolved(rules) => SecretSelection::Rules {
            rules,
            app_pin,
            advertised,
            unavailable,
            llm_fallbacks,
        },
        SecretDisambiguation::Ambiguous(secrets) => {
            if pin.is_some() && !pin_is_app && !pin_is_llm_key {
                // An unknown pin: answer like an unknown app connection id.
                let mut choices: Vec<ServiceChoice> = app_connections
                    .iter()
                    .map(ServiceChoice::from_row)
                    .collect();
                choices.extend(advertised);
                return SecretSelection::NotFound(choices);
            }
            SecretSelection::Ambiguous(
                secrets
                    .iter()
                    .map(|s| ServiceChoice::from_secret(s, host))
                    .collect(),
            )
        }
    }
}

/// What one request reports of keys that could not be read, as
/// `(credential_unavailable, credential_skipped)`: the response's, for the
/// keys that are not LLM keys, and the LLM key chosen for this request
/// whose value could not be read ([`SecretSelection::Rules`]). A request
/// that names a readable key is not told of the default it did not use.
#[must_use]
pub fn unread_for_request(
    credential_unavailable: Option<String>,
    credential_skipped: bool,
    llm_key: Option<String>,
) -> (Option<String>, bool) {
    let skipped = credential_skipped || llm_key.is_some();
    (credential_unavailable.or(llm_key), skipped)
}

/// The service a request names in its [`SERVICE_ID_HEADER`]. A value that
/// is not readable text is still a header that was sent: it is read with
/// its unreadable bytes replaced, so it names nothing and the request is
/// refused, never sent as if it had named no service.
pub fn extract_service_id(headers: &hyper::HeaderMap) -> Option<String> {
    headers
        .get(SERVICE_ID_HEADER)
        .map(|value| String::from_utf8_lossy(value.as_bytes()).into_owned())
}

/// The two places a request's pin can come from: its own
/// [`SERVICE_ID_HEADER`], and the proxy username of the tunnel it rides
/// in ([`inject::ProxyCredential::service_id`]). Not an agent session:
/// a pin lasts as long as one proxy setting does.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ServicePins<'a> {
    /// The request's own header: a choice for this one request.
    pub header: Option<&'a str>,
    /// The proxy username `service-<id>`: a choice for every request
    /// of a command that cannot send the header.
    pub proxy_user: Option<&'a str>,
}

impl<'a> ServicePins<'a> {
    /// The key this request may go with by name, before the session's
    /// services are known: the header's, which always stands, else the
    /// proxy username's. Read first where it was left unread, and the only
    /// one read: a pin the header overrides is never waited on.
    #[must_use]
    pub fn named(self) -> Option<&'a str> {
        self.header.or(self.proxy_user)
    }

    /// The pin this request resolves with, given the session's services on
    /// this host (`rules`, `app_connections`). The header always stands.
    /// The proxy username's pin stands only where it names one of
    /// those services: one proxy setting carries a command to many hosts, and
    /// a pin meant for one must not turn another's call into a
    /// `service_not_found`. Elsewhere the request resolves as if unpinned.
    #[must_use]
    pub fn choose(
        self,
        rules: &[InjectionRule],
        app_connections: &[db::AppConnectionRow],
    ) -> Option<&'a str> {
        self.header.or_else(|| {
            self.proxy_user.filter(|pin| {
                app_connections.iter().any(|c| c.id == *pin)
                    || inject::secret_choice::rules_name_secret(rules, pin)
                    || inject::llm_choice::names_llm_key(rules, pin)
            })
        })
    }
}

/// What a request's pin is refused with when it names no service of the
/// session on this host: the services it could have named. `None` when there
/// is no pin or it names one of them.
///
/// The pin a request resolves with ([`ServicePins::choose`]) is either
/// the header's, which always stands, or a proxy username's that names a
/// service here. So a pin that names nothing here is one an agent sent on
/// this very request. It is answered, never dropped: an agent that names a
/// service and mistypes must not have its call sent with another credential.
#[must_use]
pub fn unknown_pin_choices(
    pin: Option<&str>,
    rules: &[InjectionRule],
    app_connections: &[db::AppConnectionRow],
    host: &str,
) -> Option<Vec<ServiceChoice>> {
    let pin = pin?;
    let names_a_rule = rules.iter().any(|rule| {
        rule.service.as_ref().is_some_and(|s| s.id == pin)
            || rule.secret.as_ref().is_some_and(|s| s.id == pin)
    });
    if names_a_rule || app_connections.iter().any(|c| c.id == pin) {
        return None;
    }
    let mut choices: Vec<ServiceChoice> = app_connections
        .iter()
        .map(ServiceChoice::from_row)
        .collect();
    for secret in rules.iter().filter_map(|rule| rule.secret.as_ref()) {
        if !choices.iter().any(|choice| choice.id == secret.id) {
            choices.push(ServiceChoice::from_secret(secret, host));
        }
    }
    choices.extend(
        inject::llm_choice::llm_keys(rules)
            .into_iter()
            .map(|key| ServiceChoice::from_llm_key(key, host)),
    );
    Some(choices)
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

/// Inject the `x-onecli-services` response header listing available connections.
///
/// `secret_choices` are custom secrets that collide on an injection slot on
/// this host (see [`SecretSelection::Rules`]); they are listed after the
/// apps. The JSON is ASCII-escaped so a non-ASCII label reads back intact.
pub fn inject_services_header<B>(
    resp: &mut hyper::Response<B>,
    app_connections: &[db::AppConnectionRow],
    secret_choices: &[ServiceChoice],
) {
    if app_connections.is_empty() && secret_choices.is_empty() {
        return;
    }
    let mut choices: Vec<ServiceChoice> = app_connections
        .iter()
        .map(ServiceChoice::from_row)
        .collect();
    choices.extend(secret_choices.iter().cloned());
    if let Ok(json) = serde_json::to_string(&choices) {
        match hyper::header::HeaderValue::from_str(&ascii_json(&json)) {
            Ok(val) => {
                resp.headers_mut().insert(SERVICES_HEADER, val);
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
    /// Session token is invalid (DB lookup found nothing).
    InvalidToken,
    /// The token is a session's own (its id and its secret check out), and
    /// the session can no longer be used: it ended, ran out, its starter lost
    /// the vault, or its vault's profile link is broken. Answered exactly as
    /// [`Self::InvalidToken`]. Kept apart only so the bad-credential throttle
    /// does not count it as a guess.
    StoppedSession,
    /// The token is a session's own, the session has not ended or run out,
    /// and its starter cannot use its vault now (a person taken off it or
    /// suspended, an identity that is paused). A new connection is answered
    /// exactly as [`Self::InvalidToken`]. Inside a connection already open
    /// the answer says paused, not over: the session works again when its
    /// starter can.
    PausedSession,
    /// An internal error occurred (DB query, decryption, etc.), with its
    /// cause chain.
    Internal(anyhow::Error),
}

impl std::fmt::Display for ConnectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidToken => f.write_str("the session token was not accepted"),
            Self::StoppedSession => f.write_str("the agent session has stopped"),
            Self::PausedSession => f.write_str("the agent session is paused"),
            Self::Internal(error) => write!(f, "{error:#}"),
        }
    }
}

impl std::error::Error for ConnectError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Internal(error) => Some(error.as_ref()),
            _ => None,
        }
    }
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
    /// Look up the session a proxy credential proves.
    async fn find_session(&self, session_token: &str) -> Result<db::SessionRow, ConnectError>;

    /// Check an `oc_agent_` credential against its hashed row.
    async fn find_session_by_token(
        &self,
        session_token: &str,
    ) -> Result<db::SessionRow, ConnectError>;

    /// Resolve what to do for a session + host combination (without
    /// caching), with the LLM keys whose ids are in `named` read even where
    /// they would be left unread ([`inject::llm_choice::LlmKey::deferred`]):
    /// the keys a request names, or the keys a call that waited went out
    /// with. A request that names no key passes none.
    async fn resolve_naming(
        &self,
        session: &db::SessionRow,
        hostname: &str,
        named: &[&str],
    ) -> Result<ConnectResponse, ConnectError>;

    /// The secrets the session's rules select that inject on this host, as
    /// stored rows. Reads no value: nothing is decrypted and no outside
    /// source is asked.
    async fn select_secrets_for_host(
        &self,
        session: &db::SessionRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<Vec<db::SecretRow>, ConnectError>;

    /// Build injection rules from secrets matching this host. An LLM key a
    /// request goes with only when it names it
    /// ([`inject::llm_choice::LlmKey::only_when_named`]) that comes from a
    /// secret manager is read only when `named` names it.
    async fn resolve_secret_injections(
        &self,
        session: &db::SessionRow,
        hostname: &str,
        selection: &db::InjectSelection,
        named: &[&str],
    ) -> Result<SecretInjections, ConnectError>;

    /// A pasted secret's value, or `None` (after logging) when it cannot be
    /// opened: the caller skips the secret.
    async fn inline_value(
        &self,
        secret: &db::SecretRow,
        session: &db::SessionRow,
    ) -> Option<Secret>;

    /// A value read from a source, or `None` (after logging) when the source
    /// gives none: the caller skips the secret.
    async fn source_value(&self, secret: &db::SecretRow, source: &SourceValue) -> Option<Secret>;

    /// A secret's value by its origin, with the source reference it came
    /// from when a source gave it. `None` (after logging) skips the secret.
    async fn secret_value(
        &self,
        secret: &db::SecretRow,
        session: &db::SessionRow,
    ) -> (Option<Secret>, Option<SourceValue>);

    /// A secret's value as it goes on the wire: [`Self::secret_value`], with
    /// a pasted OpenAI login refreshed when it has expired. A value from a
    /// source is a raw key: the gateway never writes to it.
    async fn injected_value(
        &self,
        secret: &db::SecretRow,
        session: &db::SessionRow,
    ) -> (Option<Secret>, Option<SourceValue>);

    /// Fetch app connections matching providers for this host (deferred resolution).
    ///
    /// Returns the raw `AppConnectionRow` values filtered to providers that match
    /// the hostname. Decryption and injection rule building are deferred to
    /// per-request time via [`PolicyEngineExt::resolve_app_injection_for_request`] so that
    /// multi-connection disambiguation can happen with the `x-onecli-service-id` header.
    async fn resolve_app_connections(
        &self,
        session: &db::SessionRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<Vec<db::AppConnectionRow>, ConnectError>;

    /// For a non-injecting alias host (`apps::alias_host`, e.g.
    /// `login.salesforce.com`), the session's connections of the owning
    /// provider, credentials stripped. Used only to tell the agent which host
    /// its connection is actually bound to.
    async fn resolve_alias_connections(
        &self,
        session: &db::SessionRow,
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

    /// What the vault holds for this host that gives the session nothing:
    /// a service the session does not list, or one it lists whose credential
    /// the permission rows of `rules` withhold. Probed only when no secret
    /// injects for this session, so an uncredentialed auth failure reads as
    /// what is true ("the vault has it, this session does not", "its
    /// permission is not set", "the vault says never") rather than "nothing
    /// serves this host", and names the service. Secrets are checked before app connections, so a
    /// host with both reports the secret.
    ///
    /// A read that fails is an error, like every other read of a connect:
    /// "nothing" would tell the agent to ask for a service the vault has.
    async fn unused(
        &self,
        session: &db::SessionRow,
        hostname: &str,
        selection: &db::InjectSelection,
        rules: &db::PolicyV2Rules,
    ) -> Result<Unused, ConnectError>;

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
    /// Look up the session a proxy credential proves. The family is
    /// read from the prefix BEFORE any lookup: `oc_agent_` is checked against
    /// its hashed row, and every other token is refused without a query. So
    /// a managing key, an auth key or anything else is never compared with
    /// a session's rows.
    async fn find_session(&self, session_token: &str) -> Result<db::SessionRow, ConnectError> {
        match Family::of(session_token) {
            Family::Session => self.find_session_by_token(session_token).await,
            family => {
                warn!(
                    family = family.as_str(),
                    "connect refused: not a session's token"
                );
                Err(ConnectError::InvalidToken)
            }
        }
    }

    /// Check an `oc_agent_` credential: read its id from the token,
    /// find the live row by that id, compare the HMAC of the whole token
    /// with the stored hash in constant time, then check the expiry. Every
    /// failure is the same refusal. Logs the credential's id at most, never
    /// the token or a hash.
    async fn find_session_by_token(
        &self,
        session_token: &str,
    ) -> Result<db::SessionRow, ConnectError> {
        // No pepper: nothing can be checked, so nothing is accepted. The one
        // warning about it is written at start.
        if !self.credentials.can_hash() {
            debug!("connect refused: this gateway cannot check session tokens");
            return Err(ConnectError::InvalidToken);
        }
        // Not exactly the shape: refused without a lookup.
        let token_id =
            credentials::session_token_id(session_token).ok_or(ConnectError::InvalidToken)?;
        if let Some(stopped) = remembered_as_stopped(&self.credentials, token_id, session_token) {
            return Err(stopped);
        }
        let Some(row) = db::find_session_by_token_id(&self.pool, token_id)
            .await
            .map_err(db_err)?
        else {
            // No live session. One more question, and one compare, the same
            // for a session that stopped and for an id nobody has: the time
            // a refusal takes does not tell those two apart. It does tell a
            // live id from both (a wrong secret under a live id is refused
            // after one question): an id is not the secret, and that guess
            // is the one the throttle counts.
            let stored = db::find_any_session_hash_by_token_id(&self.pool, token_id)
                .await
                .map_err(db_err)?;
            let (hash, vault_id, ended) = match &stored {
                Some((hash, vault_id, ended)) => (hash.as_str(), vault_id.as_str(), *ended),
                None => (NO_SESSION_HASH, "", false),
            };
            if self.credentials.matches(session_token, hash).is_none() {
                return Err(ConnectError::InvalidToken);
            }
            warn!(token_id = %token_id, ended, "connect refused: agent session ended or ran out");
            if STOPPED_SESSIONS.len() >= STOPPED_MEMO_MAX {
                STOPPED_SESSIONS.clear();
            }
            let kept_for = if ended {
                ENDED_MEMO_TTL
            } else {
                RUN_OUT_MEMO_TTL
            };
            STOPPED_SESSIONS.insert(
                token_id.to_string(),
                StoppedSession {
                    hash: hash.to_string(),
                    vault_id: vault_id.to_string(),
                    until: std::time::Instant::now() + kept_for,
                },
            );
            return Err(ConnectError::StoppedSession);
        };
        let Some(matched) = self.credentials.matches(session_token, &row.secret_hash) else {
            warn!(token_id = %token_id, "connect refused: session token does not match");
            return Err(ConnectError::InvalidToken);
        };
        // The lookup's own clock already refused an expired session. This is
        // the same check by this process's clock, the one a cache hit uses.
        if credentials::is_expired(row.session.expires_at_ms, credentials::now_ms()) {
            warn!(
                token_id = %token_id,
                session_id = %row.session.id,
                "connect refused: agent session expired"
            );
            return Err(ConnectError::StoppedSession);
        }
        match usable(&self.pool, &row.session).await.map_err(db_err)? {
            Usable::Yes => {}
            Usable::StarterMayNot => {
                warn!(
                    token_id = %token_id,
                    session_id = %row.session.id,
                    starter = row.session.starter.kind(),
                    // Recorded only for an identity's session.
                    identity_id = row.session.starter.identity_id(),
                    "connect refused: the session's starter may no longer use this vault"
                );
                return Err(ConnectError::PausedSession);
            }
            Usable::Broken(reason) => {
                warn!(
                    session_id = %row.session.id,
                    workspace_id = %row.session.workspace_id,
                    reason = reason.as_str(),
                    "connect refused: the session's vault has no working profile link"
                );
                return Err(ConnectError::StoppedSession);
            }
        }

        // After the answer is known, off the request's path. Neither write
        // decides anything: a failure is logged with ids only.
        if row.touch_due {
            let (pool, org, id) = (
                self.pool.clone(),
                row.session.organization_id.clone(),
                row.session.id.clone(),
            );
            tokio::spawn(async move {
                if let Err(e) = db::touch_session(&pool, &org, &id).await {
                    warn!(session_id = %id, error = %e, "could not record agent session use");
                }
            });
        }
        if matched == PepperMatch::Old {
            if let Some(current) = self.credentials.hash(session_token) {
                let (pool, org, id, old) = (
                    self.pool.clone(),
                    row.session.organization_id.clone(),
                    row.session.id.clone(),
                    row.secret_hash.clone(),
                );
                tokio::spawn(async move {
                    if let Err(e) = db::rehash_session_token(&pool, &org, &id, &old, &current).await
                    {
                        warn!(session_id = %id, error = %e, "could not rehash session token");
                    }
                });
            }
        }
        Ok(row.session)
    }
    async fn resolve_naming(
        &self,
        session: &db::SessionRow,
        hostname: &str,
        named: &[&str],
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
        // decide Allow AND a session with a selection would get no credentials, both
        // cached for ~60s. An empty set from a good load means no rules are
        // published, which decides Allow (service permissions still apply).
        // The profile of the session's vault. `find_session` already refused
        // a session whose vault has none, or a broken link.
        let profile_id = match session.access() {
            db::SessionAccess::Profile(id) => id,
            db::SessionAccess::Broken(_) => return Err(ConnectError::StoppedSession),
        };
        let policy_rules_v2 = policy_engine::load_connect_v2(
            &self.pool,
            &session.organization_id,
            &session.workspace_id,
            Some(profile_id.as_str()),
        )
        .await
        .map_err(db_err)?;
        let inject_selection = session_selection(self, session, &policy_rules_v2).await?;

        let SecretInjections {
            rules: injection_rules,
            unavailable: secret_unavailable,
            source_values,
        } = self
            .resolve_secret_injections(session, hostname, &inject_selection, named)
            .await?;
        let app_connections = self
            .resolve_app_connections(session, hostname, &inject_selection)
            .await?;
        let alias_connections = self
            .resolve_alias_connections(session, hostname, &inject_selection)
            .await?;
        // Intercept when this host has a credential to inject. Enforcement does
        // NOT depend on this: `server/src/lib.rs` forces MITM for every authenticated
        // agent, so a block / rate-limit / approval rule on an uncredentialed host
        // is intercepted and enforced regardless.
        let has_credentials = !injection_rules.is_empty() || !app_connections.is_empty();

        // Whether the vault has a service for this host that the session
        // cannot use, answered as `not_in_session` instead of `no_service`.
        // Skipped when the session HAS a secret here whose value could not be
        // read: telling it to ask for a key it already holds sends the person
        // to the wrong fix (`credential_unavailable` answers instead).
        let credential_skipped = secret_unavailable.is_some();
        // What a request naming no key carries: an LLM key whose value could
        // not be read, or one ranked after the first of a provider whose
        // keys do not chain, serves no such request.
        let injects_unpinned = injection_rules.iter().any(InjectionRule::injects_unpinned);
        let credential_unavailable = secret_unavailable.filter(|_| !injects_unpinned);
        // An LLM key that could not be read, where it is the one such a
        // request would carry, answers the request itself, per request
        // (`select_secret_rules`).
        let llm_key_unread = injection_rules.iter().any(|rule| {
            rule.llm
                .as_ref()
                .is_some_and(|key| key.unavailable && (key.rank == 0 || key.chains()))
        });
        let Unused {
            not_in_session,
            withheld,
        } = if !injects_unpinned && credential_unavailable.is_none() && !llm_key_unread {
            self.unused(session, hostname, &inject_selection, &policy_rules_v2)
                .await?
        } else {
            Unused::default()
        };

        let plan = usage_tier(context::hooks::usage_meter(), session).await;

        // Resolve which apps this workspace may connect, cached here
        // so the per-request pre-check is DB-free. "All available" with the
        // default app access hook.
        let reachable_apps = reachable_apps(self, session).await;

        Ok(ConnectResponse {
            intercept: has_credentials
                || not_in_session.is_some()
                || !withheld.is_empty()
                || credential_unavailable.is_some(),
            injection_rules,
            app_connections,
            workspace_id: Some(session.workspace_id.clone()),
            organization_id: Some(session.organization_id.clone()),
            session_id: Some(session.id.clone()),
            session_name: Some(session.name.clone()),
            unclaimed_until_ms: session.unclaimed_until_ms,
            source_values,
            not_in_session,
            withheld,
            credential_unavailable,
            credential_skipped,
            plan,
            policy_rules_v2,
            reachable_apps,
            alias_connections,
        })
    }
    /// The secrets the session's rules select that inject on this host, as
    /// stored rows. Reads no value: nothing is decrypted and no outside
    /// source is asked.
    async fn select_secrets_for_host(
        &self,
        session: &db::SessionRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<Vec<db::SecretRow>, ConnectError> {
        // A session with no rule-driven selection injects nothing: WHICH
        // org/workspace secrets a session gets comes solely from its v2
        // allow rules.
        if !selection.picks_secrets() {
            return Ok(Vec::new());
        }

        // Never outside the vault: the vault's own secrets and the
        // organization secrets shared with it, then the second guard. A
        // rule naming another vault's secret, an organization secret not
        // shared, or the organization level finds no row.
        let shared = shared_with_vault(&self.pool, session).await?;
        let (own, linked) = tokio::join!(
            db::find_secrets_by_workspace(&self.pool, &session.workspace_id),
            db::find_org_secrets_by_ids(&self.pool, &session.organization_id, &shared.secret_ids),
        );
        let mut secrets = own.map_err(db_err)?;
        secrets.extend(linked.map_err(db_err)?);
        db::within_vault(&mut secrets, &session.workspace_id, &shared.secret_ids);
        // Rule-driven: the session's allow rules name specific secrets
        // (`secret_ids`) and/or "all secrets at a level" (`secret_scopes`).
        // NARROW the fenced candidate pool to the named ids OR the named
        // levels (a secret's own `scope`, "organization" or "workspace"). The
        // org fence is on the FETCH, so a rule naming another org's secret
        // can't pull it (the id simply isn't in the pool).
        secrets.retain(|s| selection.selects_secret(&s.id, &s.scope));

        let mut matching: Vec<_> = secrets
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

        // Keys that chain are ranked by the vault's order, read only when a
        // provider has two of them here: one key has no order to keep.
        let chained_keys = matching
            .iter()
            .filter(|s| secret_inject::llm_provider_chains(&s.type_))
            .count();
        if chained_keys > 1 {
            db::place_llm_keys(
                &self.pool,
                &session.organization_id,
                &session.workspace_id,
                &mut matching,
            )
            .await
            .map_err(db_err)?;
        }

        Ok(matching)
    }
    /// Build injection rules from secrets matching this host.
    async fn resolve_secret_injections(
        &self,
        session: &db::SessionRow,
        hostname: &str,
        selection: &db::InjectSelection,
        named: &[&str],
    ) -> Result<SecretInjections, ConnectError> {
        let matching = self
            .select_secrets_for_host(session, hostname, selection)
            .await?;

        // Every secret becomes a rule, each LLM key tagged with its rank
        // among its provider's keys, which says which goes on a request that
        // names none (`inject::llm_choice`). Values are read together, a
        // pasted OpenAI login's refresh included: a source read or a refresh
        // is a round trip, and a host served by several keys should wait for
        // the slowest, not the sum. A key a request goes with only when it
        // names it, read from a secret manager, is not read unless `named`
        // names it: a request that names no key never waits on a secret
        // manager for a key it does not use.
        let llm: Vec<_> = matching
            .iter()
            .map(|secret| secret_inject::llm_key(secret, &matching))
            .collect();
        let values = futures_util::future::join_all(matching.iter().zip(&llm).map(
            |(secret, llm)| async move {
                if read_only_when_named(secret, llm.as_ref(), named) {
                    ValueRead::Deferred
                } else if may_be_left_unread(secret, llm.as_ref()) {
                    // Its generation first, then its value
                    // (`SourceValue::generation`).
                    let generation = match secret_value_origin(secret) {
                        ValueOrigin::Source(source) => source_generation(&self.pool, &source).await,
                        _ => None,
                    };
                    let (value, source) = self.injected_value(secret, session).await;
                    ValueRead::Done((
                        value,
                        source.map(|source| SourceValue {
                            generation,
                            ..source
                        }),
                    ))
                } else {
                    ValueRead::Done(self.injected_value(secret, session).await)
                }
            },
        ))
        .await;

        let mut rules = Vec::with_capacity(matching.len());
        let mut unavailable = None;
        let mut source_values = Vec::new();
        for ((secret, llm), read) in matching.iter().zip(llm).zip(values) {
            let (value, source) = match read {
                ValueRead::Done(read) => read,
                ValueRead::Deferred => {
                    // Kept with no credential, and marked: a request that
                    // names it resolves again with it read
                    // (`resolve_from_cache_naming`).
                    rules.push(InjectionRule {
                        injections: Vec::new(),
                        ..secret_injection_rule(
                            secret,
                            "",
                            llm.map(|key| inject::llm_choice::LlmKey {
                                deferred: true,
                                ..key
                            }),
                        )
                    });
                    continue;
                }
            };
            let Some(value) = value else {
                match llm {
                    // Kept with no credential, and marked: a chain passes
                    // over it, and a request left with it goes without a
                    // key of its provider, never with another one, and is
                    // told why (`select_secret_rules`).
                    Some(key) => rules.push(InjectionRule {
                        injections: Vec::new(),
                        ..secret_injection_rule(
                            secret,
                            "",
                            Some(inject::llm_choice::LlmKey {
                                unavailable: true,
                                ..key
                            }),
                        )
                    }),
                    // Skipped, and remembered, so an upstream auth failure
                    // is answered with the truth (a selected credential
                    // that could not be read) instead of "this session has
                    // no access".
                    None => unavailable = Some(secret.id.clone()),
                }
                continue;
            };
            source_values.extend(source);
            rules.push(secret_injection_rule(secret, value.expose(), llm));
        }

        Ok(SecretInjections {
            rules,
            unavailable,
            source_values,
        })
    }

    async fn injected_value(
        &self,
        secret: &db::SecretRow,
        session: &db::SessionRow,
    ) -> (Option<Secret>, Option<SourceValue>) {
        let (Some(value), source) = self.secret_value(secret, session).await else {
            return (None, None);
        };
        let is_openai_oauth = secret.value_source == INLINE
            && secret.type_ == "openai"
            && secret_inject::is_oauth_mode(secret.metadata.as_ref());
        if !is_openai_oauth {
            return (Some(value), source);
        }
        let refreshed = secret_inject::refresh_openai_oauth_if_expired(
            &self.crypto,
            &self.pool,
            value.expose(),
            &session.organization_id,
            &secret.id,
            secret.current_version,
        )
        .await;
        (Some(refreshed.map_or(value, Secret::new)), source)
    }

    async fn secret_value(
        &self,
        secret: &db::SecretRow,
        session: &db::SessionRow,
    ) -> (Option<Secret>, Option<SourceValue>) {
        match secret_value_origin(secret) {
            ValueOrigin::Inline => (self.inline_value(secret, session).await, None),
            ValueOrigin::Source(source) => match self.source_value(secret, &source).await {
                Some(value) => (Some(value), Some(source)),
                None => (None, None),
            },
            ValueOrigin::Unusable(reason) => {
                warn!(
                    secret_id = %secret.id,
                    value_source = %secret.value_source,
                    reason,
                    "skipping secret: its value has no usable origin"
                );
                (None, None)
            }
        }
    }
    /// A pasted secret's value, opened from its stored ciphertext.
    async fn inline_value(
        &self,
        secret: &db::SecretRow,
        session: &db::SessionRow,
    ) -> Option<Secret> {
        let Some(encrypted) = secret.encrypted_value.as_deref() else {
            warn!(secret_id = %secret.id, "skipping secret: inline secret has no stored value");
            return None;
        };
        // Both secret pools are fetched fenced to the session's
        // organization, so it is the secret's owner organization.
        let owner = owners::SECRET_VALUE.owner(&session.organization_id, &secret.id);
        match self.crypto.decrypt(encrypted, &owner).await {
            Ok(v) => Some(v),
            Err(e) => {
                warn!(
                    secret_id = %secret.id,
                    error = ?e,
                    "skipping secret: decryption failed (wrong key or format mismatch)"
                );
                None
            }
        }
    }
    /// A value read through the secret's own vault's source.
    async fn source_value(&self, secret: &db::SecretRow, source: &SourceValue) -> Option<Secret> {
        match self
            .sources
            .resolve(&source.vault_id, &source.provider, &source.source_ref)
            .await
        {
            Ok(value) => Some(value),
            Err(e) => {
                warn!(
                    secret_id = %secret.id,
                    provider = %source.provider,
                    error = %e,
                    "skipping secret: its source gave no value"
                );
                None
            }
        }
    }
    /// Fetch app connections matching providers for this host (deferred resolution).
    ///
    /// Returns the raw `AppConnectionRow` values filtered to providers that match
    /// the hostname. Decryption and injection rule building are deferred to
    /// per-request time via [`PolicyEngineExt::resolve_app_injection_for_request`] so that
    /// multi-connection disambiguation can happen with the `x-onecli-service-id` header.
    async fn resolve_app_connections(
        &self,
        session: &db::SessionRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<Vec<db::AppConnectionRow>, ConnectError> {
        let providers = apps::providers_for_host(hostname);
        if providers.is_empty() {
            debug!(host = %hostname, "app_connections: no provider for host");
            return Ok(vec![]);
        }
        debug!(host = %hostname, providers = ?providers, "app_connections: matched providers");

        let matching: Vec<db::AppConnectionRow> =
            selected_app_connections(self, session, selection)
                .await?
                .into_iter()
                .filter(|c| providers.contains(&c.provider.as_str()))
                .collect();

        debug!(host = %hostname, count = matching.len(), "app_connections: deferred connections");
        Ok(matching)
    }

    async fn resolve_alias_connections(
        &self,
        session: &db::SessionRow,
        hostname: &str,
        selection: &db::InjectSelection,
    ) -> Result<Vec<db::AppConnectionRow>, ConnectError> {
        let Some(alias) = apps::alias_host(hostname) else {
            return Ok(Vec::new());
        };
        Ok(selected_app_connections(self, session, selection)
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
                        .map(ServiceChoice::from_row)
                        .collect(),
                });
            };
            // A pinned id only decides WHICH account to use — it cannot decide
            // which PROVIDER serves the path. On a path-scoped shared host
            // (www.googleapis.com: Gmail /gmail/*, Calendar /calendar/*,
            // Drive /drive/*) an id naming a different provider than the
            // request path builds rules that self-select to a path this
            // request isn't on, so NOTHING injects and the upstream 401
            // surfaces as a bogus `not_in_session`: a credential the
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
        // Then, of several GitHub services, keep the one for the account the
        // path names (a GitHub App on the repo's owner, else the person's own
        // account), so git and gh need no service header.
        let candidates = narrow_connections_by_path(app_connections, hostname, request_path);
        let candidates =
            github_account::narrow_connections_by_account(candidates, hostname, request_path);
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
                        .map(ServiceChoice::from_row)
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
            let mut host_mismatches: Vec<ServiceChoice> = Vec::new();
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
                .map(ServiceChoice::from_row)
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
                connections: vec![ServiceChoice::from_row(conn).with_host(bound_host)],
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
        // deferring it would buy nothing. Session policies are rule data of the private build,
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
                    connection: ServiceChoice::from_row(conn),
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
                let value = creds
                    .get(ch.credential_field)
                    .and_then(|v| v.as_str())
                    .filter(|value| !value.trim().is_empty())
                    .or_else(|| {
                        apps::credential_header_default(&conn.provider, ch.credential_field)
                    });
                if let Some(value) = value {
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
    async fn unused(
        &self,
        session: &db::SessionRow,
        hostname: &str,
        selection: &db::InjectSelection,
        rules: &db::PolicyV2Rules,
    ) -> Result<Unused, ConnectError> {
        // Check 1: the vault's own secrets matching this host. A session is
        // told about its vault's own only.
        let secrets = db::find_secrets_by_workspace(&self.pool, &session.workspace_id)
            .await
            .map_err(db_err)?;
        if let Some(id) = out_of_session_secret(&secrets, hostname, selection.session()) {
            return Ok(Unused {
                not_in_session: Some(OutOfSession::Secret(id)),
                withheld: Vec::new(),
            });
        }

        // Check 2: connected accounts of the host's apps in the session's
        // vault. An alias host (login.salesforce.com) counts for its owning
        // provider, so a session that does not list the account is told to
        // ask for it, not to connect one.
        let mut providers = apps::providers_for_host(hostname);
        if let Some(alias) = apps::alias_host(hostname) {
            providers.push(alias.provider);
        }
        let connections = if providers.is_empty() {
            Vec::new()
        } else {
            db::find_guidance_connections_in_vault(
                &self.pool,
                &session.workspace_id,
                &session.organization_id,
                &providers,
            )
            .await
            .map_err(db_err)?
        };
        Ok(Unused {
            not_in_session: (!connections.is_empty())
                .then(|| OutOfSession::AppConnections(unlisted_apps(&connections, selection))),
            withheld: withheld(&secrets, &connections, hostname, selection, rules),
        })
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
                            account_version: conn.account_version,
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
        // Stays for a session on its vault's profile: this is
        // the organization's own OAuth client, an app setting,
        // not a credential. It only refreshes a connection the session already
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
    ConnectError::Internal(e.context("db error"))
}

// ── Cached resolution ───────────────────────────────────────────────────

/// Resolve with caching. Checks the generic `CacheStore` first, then
/// queries the DB if needed. The cache key is [`connect_cache_key`]
/// (`connect:v17:{org}:{workspace}:{session_id}:{hostname}`), so cache
/// invalidation can target all entries for a workspace by prefix.
pub async fn resolve(
    session_token: &str,
    hostname: &str,
    policy_engine: &PolicyEngine,
    cache: &dyn CacheStore,
) -> Result<ConnectResponse, ConnectError> {
    resolve_naming(session_token, hostname, policy_engine, cache, &[]).await
}

/// [`resolve`] for a request that names `named` (its pin): a cached answer
/// that left that LLM key unread is resolved again with it read
/// ([`named_hit`]), and cached in its place.
pub async fn resolve_naming(
    session_token: &str,
    hostname: &str,
    policy_engine: &PolicyEngine,
    cache: &dyn CacheStore,
    named: &[&str],
) -> Result<ConnectResponse, ConnectError> {
    // Look up the session first: its ids make the cache key. The token is
    // never part of it. This runs on every call, so the credential itself
    // is checked at the door each time: a cache hit never stands in for it.
    let session = policy_engine.find_session(session_token).await?;

    let cache_key = connect_cache_key(
        &session.organization_id,
        &session.workspace_id,
        &session.id,
        hostname,
    );
    let slot = sealed::CacheSlot {
        organization_id: &session.organization_id,
        key: &cache_key,
    };

    match load_connect(
        &policy_engine.crypto,
        cache,
        slot,
        session_token,
        credentials::now_ms(),
    )
    .await
    {
        Loaded::Hit(response) => match named_hit(response, named) {
            NamedHit::Use(response) => {
                debug!(host = %hostname, intercept = response.intercept, "resolve: cache hit");
                return Ok(*response);
            }
            NamedHit::ReadAgain => {
                debug!(host = %hostname, "resolve: a named key is unread, resolving again");
            }
        },
        Loaded::Expired => return Err(expired_on_hit(&session.id)),
        Loaded::Miss => debug!(host = %hostname, "resolve: cache miss, querying DB"),
    }

    // Query the database (session already resolved, avoids re-querying)
    resolve_and_store(
        policy_engine,
        cache,
        slot,
        &session,
        session_token,
        hostname,
        named,
    )
    .await
}

/// Resolve `session` for `hostname` against the database and cache the
/// answer at `slot`, unless the workspace was flushed meanwhile.
///
/// The answer may hold what the flush was about: the credential of an account
/// a person has since replaced, or a service taken out. Stored after the
/// flush, it would be served for as long as an entry lasts. So the flush's
/// mark is read before the services are and again once the answer is stored,
/// and an answer whose mark moved is taken back. A flush that comes after the
/// second read drops the entry itself. A store that cannot be read is not
/// written to either: the request would only wait on it again. The request
/// that resolved goes on with its own answer, as every request already under
/// way does.
async fn resolve_and_store(
    policy_engine: &PolicyEngine,
    cache: &dyn CacheStore,
    slot: sealed::CacheSlot<'_>,
    session: &db::SessionRow,
    token: &str,
    hostname: &str,
    named: &[&str],
) -> Result<ConnectResponse, ConnectError> {
    let mark_key = flush_mark_key(&session.organization_id, &session.workspace_id);
    let before = cache.try_get_raw(&mark_key).await;
    let mut response = policy_engine
        .resolve_naming(session, hostname, named)
        .await?;
    if before.is_err() {
        return Ok(response);
    }
    store_keeping_read_keys(
        policy_engine,
        cache,
        slot,
        &Bound::of(session),
        token,
        &mut response,
    )
    .await;
    if cache.try_get_raw(&mark_key).await != before {
        debug!(host = %hostname, "flushed while resolving; the answer is not kept");
        cache.del(slot.key).await;
    }
    Ok(response)
}

/// What a cache hit is to a request that names `named`.
enum NamedHit {
    /// The hit, to use as it is.
    Use(Box<ConnectResponse>),
    /// The hit left a named LLM key unread: resolve again reading the named
    /// keys ([`store_keeping_read_keys`] then keeps the keys it had read).
    ReadAgain,
}

/// [`NamedHit`] for `response`, a cache hit, and the keys `named`.
fn named_hit(response: Box<ConnectResponse>, named: &[&str]) -> NamedHit {
    if inject::llm_choice::names_deferred_llm_key(&response.injection_rules, named) {
        NamedHit::ReadAgain
    } else {
        NamedHit::Use(response)
    }
}

/// How many turns [`store_keeping_read_keys`] spreads its entries over.
const FILL_TURNS: usize = 64;

/// One turn per group of connect cache entries: in this process, the
/// answers stored at one entry while it holds keys left unread take turns.
static FILL_TURN: std::sync::LazyLock<[tokio::sync::Mutex<()>; FILL_TURNS]> =
    std::sync::LazyLock::new(|| std::array::from_fn(|_| tokio::sync::Mutex::new(())));

/// The turn of the entry at `key`.
fn fill_turn(key: &str) -> &'static tokio::sync::Mutex<()> {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::hash::DefaultHasher::new();
    key.hash(&mut hasher);
    let [low, ..] = hasher.finish().to_le_bytes();
    &FILL_TURN[usize::from(low) % FILL_TURNS]
}

/// How long a fill's cache write may take while its sources' rows are
/// locked ([`store_keeping_read_keys`]). A write that does not finish in
/// time is taken back before the rows are let go.
const FILL_WRITE_LIMIT: std::time::Duration = std::time::Duration::from_secs(1);

/// Cache `response`, resolved for the entry at `slot` (bound to `bound`,
/// opened with `token`), and first fill the LLM keys it left unread with the
/// ones the entry cached there now has read, and their source references
/// ([`inject::llm_choice::keep_read_keys`]). They are not read again: the
/// source's value cache is this process's own, so on another gateway than
/// the one that read them a slow secret manager would hold up the request
/// for a key it does not use. Requests that take turns naming two keys then
/// find both read, and stay hits.
///
/// Nothing a revocation took comes back:
/// - The entry is read here, once the resolve is done, never before it: a
///   flush during the resolve (a key taken out, a source disconnected) has
///   dropped it.
/// - A key is carried only while its source's connection still has the
///   generation its value was read at ([`SourceValue::generation`]), so a
///   source disconnected or connected again whose flush has not landed yet
///   is not carried either.
/// - Those rows stay locked from that check until the entry is written
///   ([`db::lock_external_source_generation`]). A disconnect or a new
///   connection that comes meanwhile waits, and its flush, which follows
///   it, drops this entry. The entry is sealed before the rows are locked,
///   and its write is bounded ([`FILL_WRITE_LIMIT`]), so the locks and the
///   database connection are held for the check and one write. When a
///   carried key's source has changed, nothing is carried, and the answer
///   is stored as the resolve built it, with the rows let go.
///
/// In this process the stores at one entry take turns, so two requests that
/// named two keys together leave both read. Across processes, the later of
/// two stores at once can still drop the key the other read, and the next
/// request that names it reads it again.
async fn store_keeping_read_keys(
    policy_engine: &PolicyEngine,
    cache: &dyn CacheStore,
    slot: sealed::CacheSlot<'_>,
    bound: &Bound,
    token: &str,
    response: &mut ConnectResponse,
) {
    let crypto = &policy_engine.crypto;
    let leaves_unread = response
        .injection_rules
        .iter()
        .any(|rule| rule.llm.as_ref().is_some_and(|key| key.deferred));
    if !leaves_unread {
        store_connect(crypto, cache, slot, bound, response).await;
        return;
    }
    let _turn = fill_turn(slot.key).lock().await;
    let Loaded::Hit(cached) = load_connect(crypto, cache, slot, token, credentials::now_ms()).await
    else {
        store_connect(crypto, cache, slot, bound, response).await;
        return;
    };
    // What could be carried: the keys whose source generation is known.
    let known = |id: &str| {
        cached
            .source_values
            .iter()
            .any(|source| source.secret_id == id && source.generation.is_some())
    };
    let kept: Vec<InjectionRule> = cached
        .injection_rules
        .iter()
        .filter(|rule| rule.llm.as_ref().is_some_and(|key| known(&key.id)))
        .cloned()
        .collect();
    let mut filled = response.clone();
    let filled_ids = inject::llm_choice::keep_read_keys(&mut filled.injection_rules, &kept);
    if filled_ids.is_empty() {
        store_connect(crypto, cache, slot, bound, response).await;
        return;
    }
    let carried: Vec<SourceValue> = cached
        .source_values
        .into_iter()
        .filter(|source| filled_ids.contains(&source.secret_id))
        .collect();
    for source in &carried {
        if !filled.source_values.contains(source) {
            filled.source_values.push(source.clone());
        }
    }
    let Some(sealed) = seal_connect(crypto, slot, bound, &filled).await else {
        return;
    };

    let mut tx = match policy_engine.pool.begin().await {
        Ok(tx) => tx,
        Err(e) => {
            warn!(error = %e, "no transaction to lock sources in; no key is carried");
            store_connect(crypto, cache, slot, bound, response).await;
            return;
        }
    };
    let current = lock_current_sources(&mut tx, &carried).await;
    if !carried
        .iter()
        .all(|source| current.contains(&source.secret_id))
    {
        let _ = tx.commit().await;
        info!(
            organization_id = slot.organization_id,
            "a source changed since its key was read; no key is carried"
        );
        store_connect(crypto, cache, slot, bound, response).await;
        return;
    }
    let written = tokio::time::timeout(
        FILL_WRITE_LIMIT,
        cache.set_raw(slot.key, &sealed.json, sealed.ttl_secs),
    )
    .await;
    if written.is_err() {
        // Sent after the write on the same store, so it lands after it.
        warn!("connect entry write timed out while sources were locked; taken back");
        let _ = tokio::time::timeout(FILL_WRITE_LIMIT, cache.del(slot.key)).await;
    } else {
        *response = filled;
    }
    // The locks end here, after the write. Read only, so a failed commit
    // rolls back to the same.
    if let Err(e) = tx.commit().await {
        warn!(error = %e, "source lock transaction did not commit");
    }
}

/// A token of a session this process saw stop: within the last
/// [`ENDED_MEMO_TTL`] for one that ended, [`RUN_OUT_MEMO_TTL`] for one that
/// ran out. Refused with no query. The secret is still compared, so a wrong
/// secret under a stopped session's id goes on to the full check and is
/// counted as the guess it is.
fn remembered_as_stopped(
    hasher: &credentials::CredentialHasher,
    token_id: &str,
    session_token: &str,
) -> Option<ConnectError> {
    let stopped = STOPPED_SESSIONS.get(token_id)?.value().clone();
    if std::time::Instant::now() >= stopped.until {
        STOPPED_SESSIONS.remove(token_id);
        return None;
    }
    hasher.matches(session_token, &stopped.hash)?;
    Some(ConnectError::StoppedSession)
}

/// A credential's cache entry said it has stopped. Refused like an unknown
/// token. The log names the session, never the token.
fn expired_on_hit(session_id: &str) -> ConnectError {
    warn!(
        session_id = %session_id,
        "connect refused: session token expired (cache hit)"
    );
    ConnectError::StoppedSession
}

/// Resolve with caching, using a known `workspace_id` to skip the session DB
/// query on cache hits. Designed for per-request resolution inside MITM
/// tunnels where the session identity is already known from CONNECT time.
///
/// On cache hit: zero DB queries (just a cache lookup).
/// On cache miss: falls back to full resolution (session query + DB).
pub async fn resolve_from_cache(
    session: CachedSession<'_>,
    hostname: &str,
    policy_engine: &PolicyEngine,
    cache: &dyn CacheStore,
) -> Result<ConnectResponse, ConnectError> {
    resolve_from_cache_naming(session, hostname, policy_engine, cache, &[]).await
}

/// [`resolve_from_cache`] for a request that names `named` (its pins, or
/// the keys a call that waited went out with). A cached answer that left
/// one of those LLM keys unread ([`inject::llm_choice::LlmKey::deferred`])
/// is resolved again with it read ([`named_hit`]), and that answer is
/// cached in its place, so the next request that names it is a hit.
pub async fn resolve_from_cache_naming(
    session: CachedSession<'_>,
    hostname: &str,
    policy_engine: &PolicyEngine,
    cache: &dyn CacheStore,
    named: &[&str],
) -> Result<ConnectResponse, ConnectError> {
    let cache_key = connect_cache_key(
        session.organization_id,
        session.workspace_id,
        session.session_id,
        hostname,
    );
    let slot = sealed::CacheSlot {
        organization_id: session.organization_id,
        key: &cache_key,
    };

    match load_connect(
        &policy_engine.crypto,
        cache,
        slot,
        session.token,
        credentials::now_ms(),
    )
    .await
    {
        Loaded::Hit(response) => match named_hit(response, named) {
            NamedHit::Use(response) => return Ok(*response),
            NamedHit::ReadAgain => {
                debug!(host = %hostname, "resolve_from_cache: a named key is unread, resolving again");
            }
        },
        Loaded::Expired => return Err(expired_on_hit(session.session_id)),
        Loaded::Miss => debug!(host = %hostname, "resolve_from_cache: cache miss, querying DB"),
    }

    let row = policy_engine.find_session(session.token).await?;
    // A token is one session's for good (its id is the session's own unique
    // column), so the row found is the session this tunnel connected as.
    // Checked all the same before its answer fills that session's key, or
    // takes keys from it.
    if row.id != session.session_id {
        return policy_engine.resolve_naming(&row, hostname, named).await;
    }
    resolve_and_store(
        policy_engine,
        cache,
        slot,
        &row,
        session.token,
        hostname,
        named,
    )
    .await
}

/// What a session already resolved at CONNECT time: the ids that make
/// its cache key, and the token to resolve again on a miss. Named fields, so
/// two `&str` ids can never be swapped by position.
#[derive(Clone, Copy)]
pub struct CachedSession<'a> {
    pub organization_id: &'a str,
    pub workspace_id: &'a str,
    pub session_id: &'a str,
    pub token: &'a str,
}

impl std::fmt::Debug for CachedSession<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CachedSession")
            .field("organization_id", &self.organization_id)
            .field("workspace_id", &self.workspace_id)
            .field("session_id", &self.session_id)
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
/// make *every* path on the shared host ambiguous (including Calendar/Drive
/// requests that are unambiguous by path), forcing an `x-onecli-service-id`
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

/// The sign-in of connection `connection_id` among `rows`, the connections
/// a request was resolved with ([`db::AppConnectionRow::account_version`]).
/// 0 when no connection serves the request.
#[must_use]
pub fn account_version_of(rows: &[db::AppConnectionRow], connection_id: Option<&str>) -> i32 {
    rows.iter()
        .find(|row| Some(row.id.as_str()) == connection_id)
        .map_or(0, |row| row.account_version)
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
pub fn alias_host_choices(rows: &[db::AppConnectionRow]) -> Option<Vec<ServiceChoice>> {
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
                ServiceChoice::from_row(row).with_host(bound)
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

    /// An entry without a field the v11 namespace always writes does not
    /// parse, which the cache reads as a miss. It is never read as "no
    /// sources, nothing out of the session, nothing withheld".
    #[test]
    fn a_connect_response_missing_a_session_field_does_not_parse() {
        let parsed: Result<super::ConnectResponse, _> =
            serde_json::from_value(serde_json::json!({ "intercept": true }));
        assert!(parsed.is_err(), "parsed: {parsed:?}");
    }

    #[test]
    fn connections_header_survives_non_ascii_labels() {
        let choice = super::ServiceChoice {
            id: "sec-1".into(),
            label: Some("Clé prod 🔑".into()),
            provider: "custom".into(),
            display_name: None,
            host: None,
        };
        let mut resp = hyper::Response::new(());
        super::inject_services_header(&mut resp, &[], &[choice]);
        let raw = resp
            .headers()
            .get(super::SERVICES_HEADER)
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
    // The v2 selection is the WHOLE story for the ORG/WORKSPACE tiers. The
    // load-bearing property is that a session with nothing selected draws
    // NOTHING from those tiers. Anything else would hand a deliberately
    // restricted session every credential in the workspace and org.

    fn with_no_list(picks: db::RulePicks) -> db::InjectSelection {
        picks.in_session(db::SessionServices::default())
    }

    #[test]
    fn session_without_a_selection_injects_nothing() {
        let empty = db::InjectSelection::default();
        assert!(
            !empty.picks_secrets(),
            "no secret selection injects nothing from the org/workspace tiers"
        );
        assert!(
            !empty.picks_connections(),
            "no connection selection injects no app connections"
        );
    }

    #[test]
    fn session_with_a_selection_draws_the_narrowed_pool() {
        assert!(with_no_list(db::RulePicks {
            secret_ids: std::collections::HashSet::from(["sec-1".to_string()]),
            ..Default::default()
        })
        .picks_secrets());
        assert!(
            with_no_list(db::RulePicks {
                secret_scopes: vec!["workspace".to_string()],
                ..Default::default()
            })
            .picks_secrets(),
            "a whole-level secret target selects too, not just named ids"
        );
        assert!(with_no_list(db::RulePicks {
            connections: std::collections::HashMap::from([("conn-1".to_string(), None)]),
            ..Default::default()
        })
        .picks_connections());
        assert!(
            with_no_list(db::RulePicks {
                app_scopes: vec![("github".to_string(), "workspace".to_string())],
                ..Default::default()
            })
            .picks_connections(),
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
            session_id: None,
            session_name: None,
            unclaimed_until_ms: None,
            not_in_session: None,
            withheld: Vec::new(),
            credential_unavailable: None,
            credential_skipped: false,
            plan: "pro".to_string(),
            policy_rules_v2: db::PolicyV2Rules::default(),
            reachable_apps: db::ReachableApps::default(),
            alias_connections: Vec::new(),
            source_values: Vec::new(),
        };

        store
            .set(
                "connect:v17:acc_123:ws_1:session_1:api.anthropic.com",
                &response,
                60,
            )
            .await;

        let cached: Option<ConnectResponse> = store
            .get("connect:v17:acc_123:ws_1:session_1:api.anthropic.com")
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
                llm: None,
                service: None,
                allow_plain_http: false,
            }],
            app_connections: vec![],
            workspace_id: Some("proj_1".to_string()),
            organization_id: Some("org_1".to_string()),
            session_id: Some("session_1".to_string()),
            session_name: Some("Test".to_string()),
            unclaimed_until_ms: None,
            not_in_session: None,
            withheld: Vec::new(),
            credential_unavailable: None,
            credential_skipped: false,
            plan: "pro".to_string(),
            policy_rules_v2: db::PolicyV2Rules::default(),
            reachable_apps: db::ReachableApps::default(),
            alias_connections: Vec::new(),
            source_values: Vec::new(),
        };

        // Pre-populate the cache under the key resolve() writes.
        let key = connect_cache_key("org_1", "proj_1", "session_1", "api.example.com");
        seed_connect_cache(store.as_ref(), "org_1", &key, CRED_A, &response).await;

        // A hit never reaches the stub engine, so a wrong key would fail here.
        let engine = PolicyEngine::test_stub();
        let hit = resolve_from_cache(
            CachedSession {
                organization_id: "org_1",
                workspace_id: "proj_1",
                session_id: "session_1",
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
        let key = connect_cache_key("org_1", "ws_1", "session_1", "api.example.com");
        let response = ConnectResponse {
            intercept: true,
            session_id: Some("session_1".to_string()),
            ..Default::default()
        };
        seed_connect_cache(store.as_ref(), "org_1", &key, CRED_A, &response).await;
        let engine = PolicyEngine::test_stub();
        let session = |token| CachedSession {
            organization_id: "org_1",
            workspace_id: "ws_1",
            session_id: "session_1",
            token,
        };
        // Positive control: the token the entry was resolved for hits.
        let hit = resolve_from_cache(session(CRED_A), "api.example.com", &engine, store.as_ref())
            .await
            .expect("hit");
        assert!(hit.intercept);
        // The old token misses, and never sees the cached response.
        let old = resolve_from_cache(
            session(CRED_A_REISSUED),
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
        let key = connect_cache_key("org_1", "ws_1", "session_1", "api.example.com");
        let response = ConnectResponse {
            intercept: true,
            session_id: Some("session_1".to_string()),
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
        let session = CachedSession {
            organization_id: "org_1",
            workspace_id: "ws_1",
            session_id: "session_1",
            token: CRED_A,
        };
        // Positive control: the entry as this build writes it hits.
        let hit = resolve_from_cache(session, "api.example.com", &engine, store.as_ref())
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
        let old = resolve_from_cache(session, "api.example.com", &engine, store.as_ref()).await;
        assert!(old.is_err(), "an entry with no owner must re-resolve");
    }

    /// A database error keeps its cause: the chain is the error's source, and
    /// its text names every step.
    #[test]
    fn an_internal_error_keeps_its_cause() {
        let error = db_err(anyhow::anyhow!("connection refused").context("querying sessions"));
        let source = std::error::Error::source(&error).expect("a source");
        assert_eq!(source.to_string(), "db error");
        assert_eq!(
            error.to_string(),
            "db error: querying sessions: connection refused"
        );
    }

    /// With the database unreachable an approved request is not released:
    /// the check at release fails closed.
    #[tokio::test]
    async fn an_approved_request_is_not_released_when_the_database_cannot_be_asked() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(std::time::Duration::from_millis(300))
            .connect_lazy("postgres://unused:unused@127.0.0.1:9/unused")
            .expect("lazy pool");
        let engine = PolicyEngine::test_with_pool(pool, std::time::Duration::from_secs(1));
        // A session the database would have to be asked about, and a request
        // that names no session at all.
        for session_id in [Some("session_1".to_string()), None] {
            let ctx = context::ProxyContext {
                workspace_id: Some("ws_1".to_string()),
                organization_id: Some("org_1".to_string()),
                session_id,
                session_name: None,
                session_token: "test-token".to_string(),
                unclaimed_until_ms: None,
            };
            let held = HeldRequest {
                proxy_ctx: &ctx,
                policy_host: "api.example.com",
                method: "POST",
                path: "/v1/things",
                body: policy::ConditionBody::None,
                has_injections: true,
                is_llm_host: false,
                winning_connection_id: None,
                injected_secret_ids: &[],
                approved_with: &[],
                limited: HeldLimit::default(),
            };
            assert!(matches!(
                release_check(&engine, &held).await,
                Release::Unavailable
            ));
        }
    }

    /// The ended-session twin: ending a session flushes its vault's connect
    /// prefix, and that prefix covers the session's entry, so the same token
    /// re-resolves (and the database, which has no row, refuses it). Never
    /// a hit on the cached credentials of a session that is gone.
    #[tokio::test]
    async fn an_ended_session_misses_the_cache() {
        let store = new_store().await;
        let key = connect_cache_key("org_1", "ws_1", "session_1", "api.example.com");
        assert!(key.starts_with(&connect_cache_prefix("org_1", "ws_1")));
        let response = ConnectResponse {
            intercept: true,
            session_id: Some("session_1".to_string()),
            ..Default::default()
        };
        seed_connect_cache(store.as_ref(), "org_1", &key, CRED_A, &response).await;
        let engine = PolicyEngine::test_stub();
        let session = CachedSession {
            organization_id: "org_1",
            workspace_id: "ws_1",
            session_id: "session_1",
            token: CRED_A,
        };
        // Positive control: before the delete, the entry hits.
        let hit = resolve_from_cache(session, "api.example.com", &engine, store.as_ref())
            .await
            .expect("hit");
        assert!(hit.intercept);
        // The delete's flush, then the same token misses.
        store
            .del_by_prefix(&connect_cache_prefix("org_1", "ws_1"))
            .await;
        let after = resolve_from_cache(session, "api.example.com", &engine, store.as_ref()).await;
        assert!(after.is_err(), "an ended session must re-resolve, not hit");
    }

    /// A connection's injection key is the host under its connection's
    /// prefix, so the per-connection and per-vault flushes drop it.
    #[test]
    fn the_injection_key_sits_under_its_connection_prefix() {
        let row = conn("c1", "github");
        let key = injection_cache_key("org_1", "ws_1", &row, "api.github.com");
        assert_eq!(key, "app_injection:v6:org_1:ws_1:c1:0:api.github.com");
        assert!(key.starts_with(&connection_injection_cache_prefix("org_1", "ws_1", "c1")));
        assert!(key.starts_with(&injection_cache_prefix("org_1", "ws_1")));
        // The session-policy half: `deferred_injection_tests`.
    }

    /// The connect key names the session by id. The token appears nowhere in
    /// it, and the namespace carries its version.
    #[test]
    fn connect_cache_key_holds_ids_only() {
        let key = connect_cache_key("org_1", "ws_1", "session_1", "api.example.com");
        assert_eq!(key, "connect:v17:org_1:ws_1:session_1:api.example.com");
        assert!(key.starts_with(&connect_cache_prefix("org_1", "ws_1")));
        assert!(injection_cache_prefix("org_1", "ws_1").starts_with("app_injection:v6:"));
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
            llm: None,
            service: None,
            allow_plain_http: false,
        }];
        let response = ConnectResponse {
            intercept: true,
            injection_rules: rules.clone(),
            workspace_id: Some("ws_1".to_string()),
            organization_id: Some("org_1".to_string()),
            session_id: Some("session_1".to_string()),
            ..Default::default()
        };
        let connect_key = connect_cache_key("org_1", "ws_1", "session_1", "api.example.com");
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
            session_id: Some("session_1".to_string()),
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

    /// An entry that does not say which sign-in its connection is at, as a
    /// gateway of the build before writes it, is a miss. Read as the first
    /// sign-in, a reconnected account would match what a person approved for
    /// the one before.
    #[tokio::test]
    async fn an_entry_that_cannot_say_its_sign_in_is_a_miss() {
        let store = new_store().await;
        let key = connect_cache_key("org_1", "ws_1", "session_1", "api.github.com");
        let response = ConnectResponse {
            intercept: true,
            app_connections: vec![conn("c1", "github")],
            ..Default::default()
        };
        seed_connect_cache(store.as_ref(), "org_1", &key, CRED_A, &response).await;
        assert_eq!(outcome(store.as_ref(), &key, CRED_A, 0).await, "hit");

        let written = store.get_raw(&key).await.expect("entry written");
        let before = written.replace(r#","account_version":0"#, "");
        assert_ne!(before, written);
        store.set_raw(&key, &before, 60).await;
        assert_eq!(outcome(store.as_ref(), &key, CRED_A, 0).await, "miss");
    }

    /// A store that keeps nothing and remembers the lifetime of each write.
    #[derive(Default)]
    struct TtlStore {
        ttls: std::sync::Mutex<Vec<u64>>,
    }

    #[async_trait::async_trait]
    impl CacheStore for TtlStore {
        async fn get_raw(&self, _key: &str) -> Option<String> {
            None
        }
        async fn set_raw(&self, _key: &str, _value: &str, ttl_secs: u64) {
            self.ttls.lock().expect("ttls").push(ttl_secs);
        }
        async fn del(&self, _key: &str) {}
        async fn del_by_prefix(&self, _prefix: &str) {}
        async fn del_by_parts(&self, _head: &str, _part: &str) {}
        async fn incr(&self, _key: &str, _ttl_secs: u64) -> Option<u64> {
            None
        }
        async fn incrby(&self, _key: &str, _amount: u64, _ttl_secs: u64) -> Option<u64> {
            None
        }
    }

    /// An answer that went out without a key whose value could not be read
    /// (a secret manager out of reach, or a read that ended after a
    /// reconnect) is kept for seconds, so the key comes back soon after its
    /// source does. A complete answer keeps the full window.
    #[tokio::test]
    async fn an_answer_that_skipped_a_key_is_kept_for_seconds_only() {
        let store = TtlStore::default();
        let bound = Bound {
            token_id: "aaaaaaaaaaaa".to_string(),
            expires_at_ms: None,
        };
        for credential_skipped in [true, false] {
            let response = ConnectResponse {
                intercept: true,
                credential_skipped,
                ..Default::default()
            };
            store_connect(
                &PolicyEngine::test_stub().crypto,
                &store,
                slot_of("connect:v17:org_1:ws_1:session_1:api.example.com"),
                &bound,
                &response,
            )
            .await;
        }
        assert_eq!(
            *store.ttls.lock().expect("ttls"),
            [SKIPPED_CACHE_TTL_SECS, CACHE_TTL_SECS]
        );
    }

    /// A session's answer is cached under the session's id: neither the key
    /// nor the entry holds the token or its secret part.
    #[tokio::test]
    async fn a_session_is_cached_by_its_id_never_by_the_token() {
        let store = new_store().await;
        let key = connect_cache_key("org_1", "ws_1", "session_1", "api.example.com");
        assert_eq!(key, "connect:v17:org_1:ws_1:session_1:api.example.com");
        // The vault's flush prefix still covers it.
        assert!(key.starts_with(&connect_cache_prefix("org_1", "ws_1")));

        let bound = Bound {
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
            &Bound {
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
            "not-a-onecli-token",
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
        let key = connect_cache_key("org_1", "ws_1", "session_1", "api.example.com");
        seed_bound(
            store.as_ref(),
            &key,
            &Bound {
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
        let session = CachedSession {
            organization_id: "org_1",
            workspace_id: "ws_1",
            session_id: "session_1",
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
                &Bound {
                    token_id: "aaaaaaaaaaaa".to_string(),
                    expires_at_ms,
                },
            )
            .await;
            let got = resolve_from_cache(session, "api.example.com", &engine, store.as_ref()).await;
            match (expect_hit, got) {
                (true, Ok(response)) => assert!(response.intercept),
                (false, Err(ConnectError::StoppedSession)) => {}
                (_, other) => panic!("{expires_at_ms:?}: {:?}", other.map(|r| r.intercept)),
            }
        }
    }

    /// What a row binds to: its token's id, with the moment it stops.
    #[test]
    fn a_resolved_row_binds_to_its_token() {
        let session = db::SessionRow {
            token_id: "aaaaaaaaaaaa".to_string(),
            expires_at_ms: Some(42),
            ..Default::default()
        };
        assert_eq!(
            Bound::of(&session),
            Bound {
                token_id: "aaaaaaaaaaaa".to_string(),
                expires_at_ms: Some(42),
            }
        );
        assert_eq!(
            Bound::of(&db::SessionRow::default()),
            Bound {
                token_id: String::new(),
                expires_at_ms: None,
            }
        );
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
            format!("oc_auth_abcdefgh2345_{body}"),
            format!("oc_device_abcdefgh2345_{body}"),
            format!("oc_{hex}"),
            // Tokens of prefixes nobody makes.
            "not-a-onecli-token".to_string(),
            format!("oc_org_{hex}"),
            "oc_e2e_key".to_string(),
            "tkn".to_string(),
            "session-id".to_string(),
            "null".to_string(),
            String::new(),
            // A session token that is not exactly one.
            "oc_agent_".to_string(),
            "oc_agent_short_secret".to_string(),
            format!("oc_agent_ABCDEFGH2345_{body}"),
            // A well-formed one, on a gateway with no pepper.
            CRED_A.to_string(),
        ] {
            assert!(
                matches!(
                    engine.find_session(&token).await,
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
            with_pepper.find_session(CRED_A).await,
            Err(ConnectError::Internal(_))
        ));
    }

    /// No cache key holds a session token, whatever the caller passes.
    #[test]
    fn no_cache_key_holds_a_token_prefix() {
        let conn = conn("c1", "github");
        for key in [
            connect_cache_key("org_1", "ws_1", "session_1", "api.example.com"),
            connect_cache_prefix("org_1", "ws_1"),
            injection_cache_key("org_1", "ws_1", &conn, "api.github.com"),
            injection_cache_prefix("org_1", "ws_1"),
        ] {
            assert!(!key.contains("oc_agent_"), "{key}");
        }
    }

    /// An entry from an older shape (plain rules in v2, no profile id in v3,
    /// no service refs before v6) under its own namespace is never read: the
    /// current key is a different key.
    #[test]
    fn the_namespaces_moved_past_the_plain_shape() {
        assert!(connect_cache_prefix("o", "w").starts_with("connect:v17:"));
        assert!(injection_cache_prefix("o", "w").starts_with("app_injection:v6:"));
    }

    /// A flush drops the workspace's entries in this version's namespace and
    /// in any older one a gateway still reads during a rolling deploy (an
    /// upgrade from the last release skips versions), and leaves another
    /// workspace's alone.
    #[tokio::test]
    async fn a_flush_drops_every_namespace_of_a_rolling_deploy() {
        let store = cache::in_memory();
        let keys = [
            "connect:v17:o:w:s:api.example.com",
            "connect:v15:o:w:s:api.example.com",
            "connect:v11:o:w:s:api.example.com",
            "connect:v17:o:other:s:api.example.com",
            "connect:v11:o:other:s:api.example.com",
            "connect:v17:other:w:s:api.example.com",
        ];
        for key in keys {
            store.set_raw(key, "{}", 60).await;
        }
        drop_connect_cache(&*store, "o", "w").await;
        let mut left = Vec::new();
        for key in keys {
            if store.get_raw(key).await.is_some() {
                left.push(key);
            }
        }
        assert_eq!(left, &keys[3..]);
    }

    /// The redacted Debug of a cached session never prints its token.
    #[test]
    fn cached_session_debug_hides_token() {
        let session = CachedSession {
            organization_id: "o",
            workspace_id: "w",
            session_id: "session_1",
            token: CRED_A,
        };
        let shown = format!("{session:?}");
        assert!(!shown.contains(CRED_A), "{shown}");
        assert!(shown.contains("<redacted>"));
    }

    #[tokio::test]
    async fn cache_round_trip_with_what_gives_the_session_nothing() {
        let store = new_store().await;
        let response = ConnectResponse {
            intercept: true,
            injection_rules: vec![],
            app_connections: vec![],
            workspace_id: Some("proj_restricted".to_string()),
            organization_id: Some("org_restricted".to_string()),
            session_id: Some("session_selective".to_string()),
            session_name: Some("Selective session".to_string()),
            unclaimed_until_ms: None,
            not_in_session: Some(OutOfSession::AppConnections(vec![UnlistedApp {
                provider: "resend".to_string(),
                service_id: "conn_1".to_string(),
            }])),
            withheld: vec![Withheld {
                service_id: "conn_2".to_string(),
                provider: Some("resend".to_string()),
                why: Withholding::Never,
            }],
            credential_unavailable: Some("sec_1".to_string()),
            credential_skipped: true,
            plan: "pro".to_string(),
            policy_rules_v2: db::PolicyV2Rules::default(),
            reachable_apps: db::ReachableApps::default(),
            alias_connections: Vec::new(),
            source_values: Vec::new(),
        };

        store
            .set(
                "connect:v17:org_restricted:proj_restricted:session_selective:api.resend.com",
                &response,
                60,
            )
            .await;

        let cached: Option<ConnectResponse> = store
            .get("connect:v17:org_restricted:proj_restricted:session_selective:api.resend.com")
            .await;
        let cached = cached.expect("should be cached");
        assert_eq!(cached, response);
        assert_eq!(cached.workspace_id.as_deref(), Some("proj_restricted"));
    }

    fn secret_row(type_: &str, host_pattern: &str) -> db::SecretRow {
        db::SecretRow {
            id: format!("{type_}-{host_pattern}"),
            name: "secret".to_string(),
            scope: "workspace".to_string(),
            type_: type_.to_string(),
            value_source: "inline".to_string(),
            encrypted_value: None,
            source_ref: None,
            host_pattern: host_pattern.to_string(),
            path_pattern: None,
            injection_config: None,
            metadata: None,
            ..Default::default()
        }
    }

    /// Where a value is read from fails closed: only `inline` opens the
    /// stored ciphertext, a source needs a reference and a vault of the
    /// key's own, and a provider the row names is never taken for pasted.
    #[test]
    fn a_value_is_read_from_its_own_vaults_source_or_not_at_all() {
        let row =
            |value_source: &str, source_ref: Option<&str>, vault: Option<&str>| db::SecretRow {
                value_source: value_source.to_string(),
                source_ref: source_ref.map(str::to_string),
                workspace_id: vault.map(str::to_string),
                ..secret_row("generic", "api.example.com")
            };
        let pasted = row("inline", Some("op://ignored/item/field"), Some("v1"));
        assert_eq!(secret_value_origin(&pasted), ValueOrigin::Inline);

        let sourced = row(
            "bitwarden",
            Some("bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c"),
            Some("v1"),
        );
        assert_eq!(
            secret_value_origin(&sourced),
            ValueOrigin::Source(SourceValue {
                secret_id: sourced.id.clone(),
                vault_id: "v1".to_string(),
                provider: "bitwarden".to_string(),
                source_ref: "bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c".to_string(),
                generation: None,
            })
        );

        for unusable in [
            row("onepassword", None, Some("v1")),
            row("onepassword", Some("op://v/i/f"), None),
            row("", None, Some("v1")),
        ] {
            assert!(
                matches!(secret_value_origin(&unusable), ValueOrigin::Unusable(_)),
                "{unusable:?}"
            );
        }
    }

    /// A custom PostHog secret on a host the app registry also serves: the
    /// secret is named, whatever app the host belongs to.
    #[test]
    fn out_of_session_secret_follows_the_secret_not_the_host() {
        let secrets = [secret_row("generic", "app.posthog.com")];
        assert_eq!(
            out_of_session_secret(&secrets, "app.posthog.com", &nothing_listed()).as_deref(),
            Some("generic-app.posthog.com")
        );
        assert_eq!(
            out_of_session_secret(&secrets, "eu.posthog.com", &nothing_listed()),
            None
        );
    }

    /// Both on one host: the custom secret was scoped there on purpose, so
    /// it is the one named whichever row the query returns first.
    #[test]
    fn out_of_session_secret_prefers_a_custom_secret_to_an_llm_key() {
        let key = || secret_row("anthropic", "api.anthropic.com");
        let custom = || secret_row("generic", "api.anthropic.com");
        assert_eq!(
            out_of_session_secret(&[key()], "api.anthropic.com", &nothing_listed()).as_deref(),
            Some("anthropic-api.anthropic.com")
        );
        for secrets in [[key(), custom()], [custom(), key()]] {
            assert_eq!(
                out_of_session_secret(&secrets, "api.anthropic.com", &nothing_listed()).as_deref(),
                Some("generic-api.anthropic.com")
            );
        }
    }

    /// The injection predicate decides, carve-outs included: an OpenAI key
    /// never injects on its OAuth token host, so it is not named there.
    #[test]
    fn out_of_session_secret_ignores_secrets_that_would_not_inject() {
        let secrets = [secret_row("openai", "*.openai.com")];
        assert_eq!(
            out_of_session_secret(&secrets, "auth.openai.com", &nothing_listed()),
            None
        );
        assert_eq!(
            out_of_session_secret(&secrets, "api.openai.com", &nothing_listed()).as_deref(),
            Some("openai-*.openai.com")
        );
    }

    fn nothing_listed() -> db::SessionServices {
        db::SessionServices::default()
    }

    /// One permission row of a vault, naming a secret or an account.
    fn permission_row(
        action: &str,
        secret: Option<&str>,
        account: Option<&str>,
    ) -> db::PolicyRuleV2Row {
        db::PolicyRuleV2Row {
            id: "r1".to_string(),
            logical_id: "lr1".to_string(),
            name: "Permission".to_string(),
            source: "permission".to_string(),
            priority: 1,
            is_default: false,
            action: action.to_string(),
            rate_limit: None,
            rate_limit_window: None,
            require_approval: false,
            conditions: None,
            identities: sqlx::types::Json(Vec::new()),
            targets: sqlx::types::Json(vec![db::PolicyTargetRow {
                kind: if secret.is_some() {
                    "secret"
                } else {
                    "connection"
                }
                .to_string(),
                app_provider: None,
                app_tools: Vec::new(),
                app_connection_scope: None,
                app_connection_id: account.map(str::to_string),
                secret_id: secret.map(str::to_string),
                secret_scope: None,
                host_pattern: None,
                path_pattern: None,
                method: None,
            }]),
        }
    }

    fn account(id: &str, provider: &str, reauth_required: bool) -> db::GuidanceConnectionRow {
        db::GuidanceConnectionRow {
            id: id.to_string(),
            provider: provider.to_string(),
            scope: "workspace".to_string(),
            reauth_required,
        }
    }

    /// Listed and no permission row: not set. Listed and every row refuses:
    /// never. A row that allows, a service not listed, a secret that would
    /// not inject on the host, an account waiting on a reconnect: not named.
    #[test]
    fn withheld_names_a_listed_service_its_permission_withholds() {
        let secrets = [secret_row("generic", "app.posthog.com")];
        let accounts = [
            account("conn_ok", "resend", false),
            account("conn_reauth", "resend", true),
            account("conn_unlisted", "resend", false),
        ];
        let mut listed = db::SessionServices::default();
        listed
            .secret_ids
            .insert("generic-app.posthog.com".to_string());
        for id in ["conn_ok", "conn_reauth"] {
            listed.app_connection_ids.insert(id.to_string());
        }
        let selection = db::RulePicks::default().in_session(listed);
        let no_rows = db::PolicyV2Rules::default();
        let found = |host: &str, rules: &db::PolicyV2Rules| {
            withheld(&secrets, &accounts, host, &selection, rules)
                .into_iter()
                .map(|s| (s.service_id, s.provider, s.why))
                .collect::<Vec<_>>()
        };
        let both = |why: Withholding| {
            vec![
                ("generic-app.posthog.com".to_string(), None, why),
                ("conn_ok".to_string(), Some("resend".to_string()), why),
            ]
        };
        let rows_at = |action: &str| db::PolicyV2Rules {
            workspace: vec![
                permission_row(action, Some("generic-app.posthog.com"), None),
                permission_row(action, None, Some("conn_ok")),
            ],
            ..Default::default()
        };

        assert_eq!(
            found("app.posthog.com", &no_rows),
            both(Withholding::NotSet)
        );
        // Another host: the secret would not inject there.
        assert_eq!(
            found("eu.posthog.com", &no_rows),
            vec![(
                "conn_ok".to_string(),
                Some("resend".to_string()),
                Withholding::NotSet
            )]
        );
        // Every row refuses: the whole service is at never.
        assert_eq!(
            found("app.posthog.com", &rows_at("block")),
            both(Withholding::Never)
        );
        // A row that allows: the permission does not withhold it.
        assert_eq!(found("app.posthog.com", &rows_at("allow")), Vec::new());
        // Never with one tool allowed is carried, so it is not withheld.
        let mut mixed = rows_at("block");
        mixed.workspace.extend(rows_at("allow").workspace);
        assert_eq!(found("app.posthog.com", &mixed), Vec::new());
        // Never with one tool at ask is carried too: an ask row is an
        // allow row that needs approval, and the tool could not be asked
        // for with its credential withheld.
        let mut ask_tool = permission_row("allow", None, Some("conn_ok"));
        ask_tool.require_approval = true;
        ask_tool.targets.0[0].app_tools = vec!["send_email".to_string()];
        let never_with_ask = db::PolicyV2Rules {
            workspace: vec![permission_row("block", None, Some("conn_ok")), ask_tool],
            ..Default::default()
        };
        assert_eq!(
            found("app.posthog.com", &never_with_ask),
            vec![(
                "generic-app.posthog.com".to_string(),
                None,
                Withholding::NotSet
            )]
        );
        // A custom rule that names it is not its permission.
        let mut custom = permission_row("allow", Some("generic-app.posthog.com"), None);
        custom.source = "custom".to_string();
        let rules = db::PolicyV2Rules {
            workspace: vec![custom],
            ..Default::default()
        };
        assert_eq!(found("app.posthog.com", &rules), both(Withholding::NotSet));
        // Nothing listed: nothing named.
        assert_eq!(
            withheld(
                &secrets,
                &accounts,
                "app.posthog.com",
                &db::InjectSelection::default(),
                &no_rows
            ),
            Vec::new()
        );
    }

    /// Not set before never. Within each, a secret of the host before an
    /// account, and an account only for a request its app serves.
    #[test]
    fn withheld_for_picks_the_service_the_request_is_about() {
        let service = |id: &str, provider: Option<&str>, why| Withheld {
            service_id: id.to_string(),
            provider: provider.map(str::to_string),
            why,
        };
        let key = service("sec_1", None, Withholding::NotSet);
        let calendar = service("conn_cal", Some("google-calendar"), Withholding::NotSet);
        let never_key = service("sec_never", None, Withholding::Never);
        let gmail_unset = service("conn_gmail", Some("gmail"), Withholding::NotSet);
        let gmail = ("gmail.googleapis.com", "/gmail/v1/users/me/messages");
        assert_eq!(
            withheld_for(&[calendar.clone(), key.clone()], gmail.0, gmail.1),
            Some(&key)
        );
        // A Calendar account does not answer for a Gmail request.
        assert_eq!(withheld_for(&[calendar], gmail.0, gmail.1), None);
        assert_eq!(withheld_for(&[], gmail.0, gmail.1), None);
        // One that is not set is named before one at never, key or not.
        assert_eq!(
            withheld_for(&[never_key.clone(), gmail_unset.clone()], gmail.0, gmail.1),
            Some(&gmail_unset)
        );
        assert_eq!(
            withheld_for(std::slice::from_ref(&never_key), gmail.0, gmail.1),
            Some(&never_key)
        );
    }

    /// A secret the session lists is in the session: it is never the one
    /// named, even when no rule picks it.
    #[test]
    fn out_of_session_secret_never_names_a_listed_secret() {
        let secrets = [secret_row("generic", "app.posthog.com")];
        let mut session = db::SessionServices::default();
        session
            .secret_ids
            .insert("generic-app.posthog.com".to_string());
        assert_eq!(
            out_of_session_secret(&secrets, "app.posthog.com", &session),
            None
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

    fn unlisted(provider: &str, service_id: &str) -> UnlistedApp {
        UnlistedApp {
            provider: provider.to_string(),
            service_id: service_id.to_string(),
        }
    }

    /// One entry per app, in the order its first account was connected,
    /// naming that account.
    #[test]
    fn unlisted_apps_groups_accounts_by_app() {
        let rows = [
            guidance_row("c1", "resend", "organization"),
            guidance_row("c2", "gmail", "organization"),
            guidance_row("c3", "gmail", "workspace"),
            guidance_row("c4", "resend", "organization"),
        ];
        assert_eq!(
            unlisted_apps(&rows, &db::InjectSelection::default()),
            vec![unlisted("resend", "c1"), unlisted("gmail", "c2")]
        );
    }

    /// An account the session already lists is not missing, and one waiting
    /// on a reconnect cannot be fixed by asking for it. An app left with no such
    /// account is absent.
    #[test]
    fn unlisted_apps_skips_usable_and_reauth_accounts() {
        let mut needs_reconnect = guidance_row("c3", "github", "workspace");
        needs_reconnect.reauth_required = true;
        let rows = [
            guidance_row("c1", "resend", "workspace"),
            guidance_row("c2", "gmail", "organization"),
            needs_reconnect,
            guidance_row("c4", "gmail", "workspace"),
        ];
        let mut listed = db::SessionServices::default();
        for id in ["c1", "c2"] {
            listed.app_connection_ids.insert(id.to_string());
        }
        let selection = db::RulePicks::default().in_session(listed);
        assert_eq!(
            unlisted_apps(&rows, &selection),
            vec![unlisted("gmail", "c4")]
        );
    }

    /// On a host several apps share, only the app serving the request's path
    /// is offered: a Calendar account never answers for a Gmail request.
    #[test]
    fn unlisted_app_for_follows_the_request_path() {
        let apps = [unlisted("google-calendar", "c1"), unlisted("gmail", "c2")];
        let host = "www.googleapis.com";
        assert_eq!(
            unlisted_app_for(&apps, host, "/gmail/v1/users/me/messages"),
            Some(&apps[1])
        );
        assert_eq!(
            unlisted_app_for(&apps[..1], host, "/gmail/v1/users/me/messages"),
            None
        );
        assert_eq!(unlisted_app_for(&apps, host, "/drive/v3/files"), None);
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

    /// A selected Salesforce connection bound to one org, and a request to the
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
            llm: None,
            service: None,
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

    /// A request in flight during a reconnect may cache the first account's
    /// rules after the flush. They are never the reconnected service's.
    #[tokio::test]
    async fn rules_cached_for_an_account_are_not_the_reconnected_ones() {
        let engine = PolicyEngine::test_stub();
        let store = new_store().await;
        let before = conn("c1", "google-calendar");
        seed_app_injection(
            &store,
            &before,
            "www.googleapis.com",
            vec![bearer_rule("/calendar/*", "first-account")],
            None,
            None,
        )
        .await;
        let reconnected = db::AppConnectionRow {
            account_version: 1,
            ..before.clone()
        };
        let resolve = |row: db::AppConnectionRow| {
            let (engine, store) = (&engine, &store);
            async move {
                engine
                    .resolve_app_injection_for_request(
                        std::slice::from_ref(&row),
                        "www.googleapis.com",
                        Some("/calendar/v3/events"),
                        None,
                        "o1",
                        "p1",
                        &**store,
                    )
                    .await
                    .unwrap()
            }
        };

        assert!(matches!(
            resolve(before).await,
            AppConnectionResult::Rules { .. }
        ));
        // Not from the cache: this row holds no credential to build from.
        assert!(matches!(
            resolve(reconnected).await,
            AppConnectionResult::NoConnections
        ));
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

        // An explicit x-onecli-service-id is a deliberate override: the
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
        // bogus `not_in_session`. The Calendar connection serves the path,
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
        // x-onecli-service-id header.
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
            access_limit: None,
            ..Default::default()
        }
    }

    fn selection(
        connections: &[(&str, Option<serde_json::Value>)],
        boundaries: &[(&str, serde_json::Value)],
    ) -> db::InjectSelection {
        db::RulePicks {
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
        .in_session(db::SessionServices::default())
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
                // Named rule: its own selection (the fold already composed the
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
            "a named rule keeps its composed scope: re-application is a no-op"
        );
        assert_eq!(
            rows[1].access_limit,
            Some(serde_json::json!({ "repositories": ["org/b"] })),
            "a provider-level rule inherits the boundary it never named"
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

    /// A test double that applies `repositories` and composes by exact match.
    struct Overlap;
    impl context::hooks::RequestScope for Overlap {
        fn attach(
            &self,
            bound: Option<&serde_json::Value>,
            selection: Option<&serde_json::Value>,
        ) -> Option<serde_json::Value> {
            let (Some(a), Some(b)) = (bound, selection) else {
                return bound.or(selection).cloned();
            };
            let list =
                |v: &serde_json::Value| v["repositories"].as_array().cloned().unwrap_or_default();
            let both: Vec<_> = list(a)
                .into_iter()
                .filter(|e| list(b).contains(e))
                .collect();
            Some(serde_json::json!({ "repositories": both }))
        }
        fn can_apply(&self, _provider: &str, stored: &serde_json::Value) -> bool {
            stored["repositories"].is_array()
        }
    }

    #[test]
    fn a_connections_own_limit_narrows_with_the_rules_and_is_never_replaced() {
        let limited = |id: &str, scope: &str| db::AppConnectionRow {
            scope: scope.into(),
            access_limit: Some(serde_json::json!({ "repositories": ["org/a", "org/b"] })),
            ..conn(id)
        };
        let mut rows = vec![
            limited("alone", "workspace"),
            limited("with-rule", "workspace"),
            limited("with-boundary", "organization"),
            limited("with-both", "workspace"),
        ];
        let some = |names: &[&str]| serde_json::json!({ "repositories": names });
        let sel = selection(
            &[
                ("alone", None),
                ("with-rule", Some(some(&["org/b", "org/c"]))),
                ("with-both", Some(some(&["org/a", "org/b"]))),
            ],
            &[
                ("with-boundary", some(&["org/a", "org/z"])),
                ("with-both", some(&["org/b", "org/z"])),
            ],
        );
        // The rule's side as the real fold hands it over: one of the two, or
        // both already composed here by the double.
        stamp_access_limits(&mut rows, &sel, &Overlap);
        let stamped: Vec<_> = rows.into_iter().map(|r| r.access_limit).collect();
        assert_eq!(
            stamped,
            [
                Some(some(&["org/a", "org/b"])),
                Some(some(&["org/b"])),
                Some(some(&["org/a"])),
                Some(some(&["org/b"])),
            ]
        );
    }

    /// A test double that lets a call through when its path is in the limit.
    struct ByPath {
        each_request: bool,
        goes_on: bool,
    }
    #[async_trait::async_trait]
    impl context::hooks::RequestScope for ByPath {
        fn checks_each_request(&self, _provider: &str) -> bool {
            self.each_request
        }
        fn relies_on_an_earlier_check(&self, _host: &str, _path: &str) -> bool {
            self.goes_on
        }
        async fn check(
            &self,
            policy: Option<&serde_json::Value>,
            request: &context::hooks::ScopedRequest<'_>,
        ) -> Option<context::hooks::Refusal> {
            let paths = policy?["paths"].as_array()?;
            if paths.iter().any(|p| p == request.path) {
                return None;
            }
            Some(context::hooks::Refusal {
                response: context::hooks::forbidden("no", "no"),
                rule_name: String::new(),
                reason: String::new(),
            })
        }
    }

    /// A call that waited is judged by the limit its connection has when it
    /// is let go, not by the one it was held with.
    #[tokio::test]
    async fn a_call_that_waited_is_judged_by_the_limit_of_now() {
        let ctx = context::ProxyContext {
            workspace_id: None,
            organization_id: None,
            session_id: None,
            session_name: None,
            session_token: String::new(),
            unclaimed_until_ms: None,
        };
        let (a, b) = (
            serde_json::json!({ "paths": ["/a"] }),
            serde_json::json!({ "paths": ["/b"] }),
        );
        let nothing = context::hooks::nothing_allowed();
        // Held with, now, whether each request is checked, whether the call
        // goes on from an earlier one, and the answer. The call is for `/a`.
        let cases = [
            (None, None, true, false, true),
            (Some(&a), Some(&a), true, false, true),
            (None, Some(&a), true, false, true),
            (None, Some(&b), true, false, false),
            (Some(&a), Some(&b), true, false, false),
            (Some(&b), Some(&a), true, false, true),
            (Some(&a), None, true, false, true),
            (Some(&a), Some(&nothing), true, false, false),
            // A limit kept by the token: the same one goes, a new one is not
            // in the token the call carries.
            (Some(&a), Some(&a), false, false, true),
            (Some(&b), Some(&a), false, false, false),
            // A call that goes on from an earlier one: only under the limit
            // that one was checked by, or none.
            (Some(&a), Some(&a), true, true, true),
            (Some(&a), None, true, true, true),
            (None, Some(&a), true, true, false),
            (Some(&b), Some(&a), true, true, false),
        ];
        for (before, now, each_request, goes_on, goes) in cases {
            let row = db::AppConnectionRow {
                access_limit: now.cloned(),
                ..conn("c")
            };
            let held = HeldRequest {
                proxy_ctx: &ctx,
                policy_host: "api.example.com",
                method: "GET",
                path: "/a",
                body: policy::ConditionBody::None,
                has_injections: true,
                is_llm_host: false,
                winning_connection_id: Some("c"),
                injected_secret_ids: &[],
                approved_with: &[],
                limited: HeldLimit {
                    limit: before,
                    ..HeldLimit::default()
                },
            };
            let scope = ByPath {
                each_request,
                goes_on,
            };
            assert_eq!(
                within_limit(&scope, &row, &held).await,
                goes,
                "{before:?} then {now:?}, each request: {each_request}, goes on: {goes_on}"
            );
        }
    }

    #[test]
    fn an_approved_call_goes_only_with_the_credential_it_waited_with() {
        let ctx = context::ProxyContext {
            workspace_id: None,
            organization_id: None,
            session_id: None,
            session_name: None,
            session_token: String::new(),
            unclaimed_until_ms: None,
        };
        let key_rule = |path: &str, id: &str, version: i32| InjectionRule {
            path_pattern: path.to_string(),
            injections: Vec::new(),
            secret: None,
            llm: None,
            service: Some(ServiceRef::secret(id).at(version)),
            allow_plain_http: false,
        };
        let now = ConnectResponse {
            app_connections: vec![db::AppConnectionRow {
                account_version: 2,
                ..conn("c")
            }],
            injection_rules: vec![key_rule("*", "k", 5), key_rule("/other/*", "off", 1)],
            ..Default::default()
        };
        let app = |version| ServiceRef::app_connection("c").at(version);
        let key = |version| ServiceRef::secret("k").at(version);
        let cases: [(Vec<ServiceRef>, bool); 8] = [
            (vec![], true),
            (vec![app(2)], true),
            (vec![app(1)], false),
            (vec![key(5)], true),
            (vec![key(4)], false),
            (vec![app(2), key(5)], true),
            // One of the two was replaced.
            (vec![app(2), key(4)], false),
            // A key of another path is not the one this call carries.
            (vec![ServiceRef::secret("off").at(1)], false),
        ];
        for (approved_with, goes) in cases {
            let held = HeldRequest {
                proxy_ctx: &ctx,
                policy_host: "api.example.com",
                method: "POST",
                path: "/a",
                body: policy::ConditionBody::None,
                has_injections: true,
                is_llm_host: false,
                winning_connection_id: None,
                injected_secret_ids: &[],
                approved_with: &approved_with,
                limited: HeldLimit::default(),
            };
            assert_eq!(same_credentials(&now, &held), goes, "{approved_with:?}");
        }
    }

    #[test]
    fn a_limit_this_build_cannot_apply_refuses_and_is_never_ignored() {
        use context::hooks::RequestScope;
        let stored = [
            serde_json::json!({ "somethingNew": ["x"] }),
            serde_json::json!("repositories"),
            serde_json::json!(null),
        ];
        for value in stored {
            let mut rows = vec![db::AppConnectionRow {
                access_limit: Some(value.clone()),
                ..conn("c")
            }];
            stamp_access_limits(&mut rows, &selection(&[("c", None)], &[]), &Overlap);
            assert!(
                Overlap.allows_nothing(rows[0].access_limit.as_ref()),
                "{value}"
            );
        }
        // A build with no limits refuses one that is there, readable or not.
        let mut rows = vec![db::AppConnectionRow {
            access_limit: Some(serde_json::json!({ "repositories": ["org/a"] })),
            ..conn("c")
        }];
        let plain = context::hooks::request_scope();
        stamp_access_limits(&mut rows, &selection(&[("c", None)], &[]), plain);
        assert!(reaches_nothing(&rows[0]));
    }

    #[test]
    fn the_default_scope_stamps_no_access_limit_at_all() {
        // Without a scope hook no rule's scope is stamped: selection AND
        // boundary alike are ignored, so the credential injects unscoped.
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
                llm: None,
                service: None,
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
                llm: None,
                service: Some(common::service_ref::ServiceRef::app_connection(&conn.id)),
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
            rules[0].service,
            Some(common::service_ref::ServiceRef::app_connection(&conn.id))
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
        async fn del_by_parts(&self, _head: &str, _part: &str) {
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
        let ids = |connections: &[ServiceChoice]| {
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

#[cfg(test)]
mod connection_pins_tests {
    use super::*;

    fn conn(id: &str) -> db::AppConnectionRow {
        db::AppConnectionRow {
            id: id.into(),
            provider: "gmail".into(),
            ..Default::default()
        }
    }

    fn secret_rule(id: &str) -> InjectionRule {
        InjectionRule {
            path_pattern: "*".into(),
            injections: vec![],
            secret: Some(inject::secret_choice::SecretRef {
                id: id.into(),
                name: id.into(),
                scope: "workspace".into(),
            }),
            llm: None,
            service: None,
            allow_plain_http: false,
        }
    }

    fn pins<'a>(header: Option<&'a str>, proxy_user: Option<&'a str>) -> ServicePins<'a> {
        ServicePins { header, proxy_user }
    }

    #[test]
    fn the_header_always_stands_even_naming_nothing() {
        let chosen = pins(Some("gone"), Some("c1")).choose(&[], &[conn("c1")]);
        assert_eq!(chosen, Some("gone"));
    }

    #[test]
    fn the_proxy_user_pin_stands_where_it_names_a_service_here() {
        let rules = [secret_rule("s1")];
        let conns = [conn("c1")];
        assert_eq!(pins(None, Some("c1")).choose(&rules, &conns), Some("c1"));
        assert_eq!(pins(None, Some("s1")).choose(&rules, &conns), Some("s1"));
    }

    #[test]
    fn the_proxy_user_pin_is_dropped_where_it_names_nothing_here() {
        let rules = [secret_rule("s1")];
        let conns = [conn("c1")];
        assert_eq!(pins(None, Some("elsewhere")).choose(&rules, &conns), None);
        assert_eq!(pins(None, None).choose(&rules, &conns), None);
    }

    #[test]
    fn the_proxy_user_pin_stands_where_it_names_an_llm_key_here() {
        let rules = llm_key_selection_tests::anthropic_keys();
        assert_eq!(pins(None, Some("sub-2")).choose(&rules, &[]), Some("sub-2"));
    }

    /// The key read before the rules are known is the one the request may
    /// go with: the header's over the proxy username's, as `choose` has it,
    /// so a key the header overrides is never waited on.
    #[test]
    fn the_key_named_is_the_headers_over_the_proxy_users() {
        assert_eq!(pins(Some("sub-1"), Some("sub-2")).named(), Some("sub-1"));
        assert_eq!(pins(None, Some("sub-2")).named(), Some("sub-2"));
        assert_eq!(pins(None, None).named(), None);
        let rules = llm_key_selection_tests::anthropic_keys();
        let both = pins(Some("sub-1"), Some("sub-2"));
        assert_eq!(both.named(), both.choose(&rules, &[]));
    }
}

#[cfg(test)]
mod llm_key_selection_tests {
    use super::*;
    use inject::llm_choice::{LlmKey, Rests};

    const HOST: &str = "api.anthropic.com";

    fn llm_rule(id: &str, rank: u16) -> InjectionRule {
        InjectionRule {
            path_pattern: "*".into(),
            injections: vec![Injection::SetHeader {
                name: "x-api-key".into(),
                value: id.to_string().into(),
            }],
            secret: None,
            llm: Some(LlmKey {
                id: id.into(),
                name: format!("{id} name"),
                provider: "anthropic".into(),
                rank,
                subscription: true,
                unavailable: false,
                version: 0,
                deferred: false,
            }),
            service: Some(common::service_ref::ServiceRef::secret(id)),
            allow_plain_http: false,
        }
    }

    /// A session's two Claude subscriptions, `sub-1` ranked first.
    pub(super) fn anthropic_keys() -> Vec<InjectionRule> {
        vec![llm_rule("sub-1", 0), llm_rule("sub-2", 1)]
    }

    /// The LLM keys a selection puts on the request, its app pin, the keys
    /// it lists to the agent, and the keys it may move to.
    fn chosen(
        selection: SecretSelection,
    ) -> (Vec<String>, Option<String>, Vec<String>, Vec<String>) {
        let SecretSelection::Rules {
            rules,
            app_pin,
            advertised,
            llm_fallbacks,
            ..
        } = selection
        else {
            panic!("expected rules, got {selection:?}");
        };
        let ids = |rules: &[InjectionRule]| {
            rules
                .iter()
                .filter_map(|rule| rule.llm.as_ref().map(|key| key.id.clone()))
                .collect()
        };
        let advertised = advertised.into_iter().map(|choice| choice.id).collect();
        (ids(&rules), app_pin, advertised, ids(&llm_fallbacks))
    }

    #[test]
    fn no_pin_goes_with_the_first_key_and_may_move_to_the_next() {
        let selection = select_secret_rules(
            anthropic_keys(),
            &[],
            HOST,
            Some("/v1/messages"),
            None,
            &Rests::new(),
        );
        assert_eq!(
            chosen(selection),
            (
                vec!["sub-1".into()],
                None,
                vec!["sub-1".into(), "sub-2".into()],
                vec!["sub-2".into()]
            )
        );
    }

    #[test]
    fn a_resting_first_key_is_passed_over() {
        let rests = Rests::from([("sub-1".to_string(), u64::MAX)]);
        let selection = select_secret_rules(
            anthropic_keys(),
            &[],
            HOST,
            Some("/v1/messages"),
            None,
            &rests,
        );
        let (ids, _, _, fallbacks) = chosen(selection);
        assert_eq!(ids, ["sub-2"]);
        assert!(fallbacks.is_empty());
    }

    #[test]
    fn a_pin_goes_with_the_key_it_names_and_is_no_app_pin() {
        let selection = select_secret_rules(
            anthropic_keys(),
            &[],
            HOST,
            Some("/v1/messages"),
            Some("sub-2"),
            &Rests::new(),
        );
        let (ids, app_pin, _, fallbacks) = chosen(selection);
        assert_eq!(ids, ["sub-2"]);
        assert_eq!(app_pin, None);
        assert!(fallbacks.is_empty());
    }

    /// A named key that cannot be read, scoped to `/v1/*`, is reported to a
    /// request on its path, and not to one on another path, which it would
    /// never serve.
    #[test]
    fn an_unreadable_key_is_reported_only_on_its_paths() {
        let unavailable = |path| {
            let mut first = llm_rule("sub-1", 0);
            first.path_pattern = "/v1/*".into();
            first.injections.clear();
            if let Some(key) = first.llm.as_mut() {
                key.unavailable = true;
            }
            let rules = vec![first, llm_rule("sub-2", 1)];
            let SecretSelection::Rules {
                rules, unavailable, ..
            } = select_secret_rules(rules, &[], HOST, Some(path), Some("sub-1"), &Rests::new())
            else {
                panic!("expected rules");
            };
            assert!(rules.iter().all(|rule| rule.llm.is_none()), "{rules:?}");
            unavailable
        };
        assert_eq!(unavailable("/v1/messages").as_deref(), Some("sub-1"));
        assert_eq!(unavailable("/health"), None);
    }

    /// Two custom secrets fill one slot and the pin names an LLM key: the
    /// custom secrets still need a choice, and the pin is no unknown one.
    #[test]
    fn an_llm_key_pin_leaves_colliding_custom_secrets_ambiguous() {
        let custom = |id: &str| InjectionRule {
            secret: Some(inject::secret_choice::SecretRef {
                id: id.into(),
                name: id.into(),
                scope: "workspace".into(),
            }),
            llm: None,
            injections: vec![Injection::SetHeader {
                name: "x-team".into(),
                value: id.to_string().into(),
            }],
            ..llm_rule(id, 0)
        };
        let mut rules = anthropic_keys();
        rules.extend([custom("c1"), custom("c2")]);
        let selection = select_secret_rules(
            rules,
            &[],
            HOST,
            Some("/v1/messages"),
            Some("sub-2"),
            &Rests::new(),
        );
        assert!(
            matches!(selection, SecretSelection::Ambiguous(_)),
            "{selection:?}"
        );
    }

    #[test]
    fn an_unknown_pin_is_answered_with_every_llm_key() {
        let rules = anthropic_keys();
        assert!(unknown_pin_choices(Some("sub-2"), &rules, &[], HOST).is_none());
        assert!(unknown_pin_choices(None, &rules, &[], HOST).is_none());

        let choices = unknown_pin_choices(Some("sub-3"), &rules, &[], HOST).expect("refused");
        let json = serde_json::to_value(&choices).expect("json");
        assert_eq!(
            json,
            serde_json::json!([
                {"id": "sub-1", "label": "sub-1 name", "provider": "anthropic", "display_name": "Anthropic", "host": HOST},
                {"id": "sub-2", "label": "sub-2 name", "provider": "anthropic", "display_name": "Anthropic", "host": HOST},
            ])
        );
    }
}

#[cfg(test)]
mod unused_tests {
    use super::{ConnectError, PolicyEngineExt as _};
    use context::PolicyEngine;

    /// A vault whose services cannot be read is not a vault with none: the
    /// agent would be told to ask for a service that is already there.
    #[tokio::test]
    async fn a_failed_read_is_an_error_and_never_an_empty_answer() {
        // A pool whose database cannot be reached, and that gives up soon.
        let pool = sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(std::time::Duration::from_millis(200))
            .connect_lazy("postgres://unused:unused@127.0.0.1:9/unused")
            .expect("lazy pool");
        let engine = PolicyEngine::test_with_pool(pool, std::time::Duration::from_secs(1));
        let unused = engine
            .unused(
                &db::SessionRow::default(),
                "api.example.test",
                &db::InjectSelection::default(),
                &db::PolicyV2Rules::default(),
            )
            .await;
        assert!(
            matches!(unused, Err(ConnectError::Internal(_))),
            "{unused:?}"
        );
    }
}

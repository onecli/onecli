//! Bitwarden Secrets Manager as a source.
//!
//! The connection is a machine account's access token, sealed in the
//! vault's `external_sources` row with the region it signed in at. A key
//! with `value_source = "bitwarden"` holds `bw://<secret id>` and resolves
//! through its vault's token.
//!
//! The gateway signs in once per session (`bitwarden_api`) and keeps the
//! bearer and the organization key in memory for the bearer's lifetime.
//! Bitwarden seals names and values in the client, so they are opened here
//! (`bitwarden_crypto`) and never stored.
//!
//! Browsing goes projects, then a project's secrets, by id, so a key keeps
//! working after a rename in Bitwarden. A secret can also be shared with the
//! machine account by itself: those sit in a folder of their own, last.

use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use crypto::{owners, CryptoService, Secret};
use db::ExternalSourceGeneration;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use tokio::time::Instant;
use tracing::warn;

pub use crate::bitwarden_api::Region;
use crate::bitwarden_api::{self as api, BwError, Endpoints, SealedProject, SealedSecretName};
use crate::bitwarden_crypto::{is_uuid, AccessToken, Key};
use crate::listings::Listings;
use crate::session::{Live, SessionState, Sessions};
use crate::source_ref::segments_after;
use crate::{
    Connected, EntryKind, InvalidRef, Problem, SourceEntry, SourceError, SourceProvider, SourceRef,
    SourceStatus,
};

pub const PROVIDER: &str = "bitwarden";
/// How long a passed check is trusted by `status`.
const STATUS_OK_TTL: Duration = Duration::from_secs(30);
/// A bearer is replaced this long before it ends, so a call never starts
/// with one about to lapse.
const BEARER_MARGIN: Duration = Duration::from_secs(60);
/// How long a sign-in that failed is not tried again. The reads waiting
/// behind it, and the ones that follow, get its answer instead of each
/// asking Bitwarden once more.
const SIGN_IN_REST: Duration = Duration::from_secs(60);
/// The folder of the secrets shared with the machine account one by one: its
/// id, which no project has, and its name.
const SHARED_ID: &str = "shared";
const SHARED_NAME: &str = "Shared directly";

/// `raw` when it is `bw://<secret id>`, the id a lowercase UUID.
pub fn parse_ref(raw: &str) -> Result<SourceRef, InvalidRef> {
    let mut segments = segments_after(raw, "bw").ok_or(InvalidRef)?;
    let (Some(id), None) = (segments.next(), segments.next()) else {
        return Err(InvalidRef);
    };
    if !is_uuid(id) || id.bytes().any(|b| b.is_ascii_uppercase()) {
        return Err(InvalidRef);
    }
    Ok(SourceRef::checked(raw))
}

/// The secret id of a parsed reference.
fn secret_id(source_ref: &SourceRef) -> &str {
    source_ref.segments().next().unwrap_or_default()
}

/// Which Bitwarden the gateway talks to: Bitwarden's cloud, or one server
/// the operator runs.
#[derive(Debug, Clone, Default)]
pub struct BitwardenConfig {
    /// The operator's server, without a trailing slash. `None`: the cloud.
    server: Option<String>,
}

impl BitwardenConfig {
    /// Read `BITWARDEN_SERVER_URL`. Unset or empty means Bitwarden's cloud.
    ///
    /// # Errors
    ///
    /// When the variable is set to something that is not an `https`
    /// address (or `http` on this machine). The gateway then does not
    /// start: falling back to the cloud would send a self-hosted token
    /// there.
    pub fn from_env() -> anyhow::Result<Self> {
        Self::from_setting(std::env::var("BITWARDEN_SERVER_URL").ok().as_deref())
    }

    fn from_setting(setting: Option<&str>) -> anyhow::Result<Self> {
        let Some(raw) = setting.map(str::trim).filter(|raw| !raw.is_empty()) else {
            return Ok(Self::default());
        };
        let server = api::server_url(raw).ok_or_else(|| {
            anyhow::anyhow!(
                "BITWARDEN_SERVER_URL must be an https address with no credentials, query or fragment"
            )
        })?;
        Ok(Self {
            server: Some(server),
        })
    }

    /// Where a new token is tried, in order: the operator's server alone,
    /// or each region of the cloud.
    fn homes(&self) -> Vec<(Option<Region>, Endpoints)> {
        match &self.server {
            Some(server) => vec![(None, Endpoints::server(server))],
            None => Region::ALL
                .into_iter()
                .map(|region| (Some(region), Endpoints::cloud(region)))
                .collect(),
        }
    }

    /// Where a connection of `region` answers. `None` when the connection
    /// was made for an operator's server and none is set now.
    fn endpoints(&self, region: Option<Region>) -> Option<Endpoints> {
        match &self.server {
            Some(server) => Some(Endpoints::server(server)),
            None => region.map(Endpoints::cloud),
        }
    }
}

/// Kept in `external_sources.connection_data`.
///
/// No `Debug` and no `Clone`: it carries a credential.
#[derive(Serialize, Deserialize)]
pub struct BitwardenConnection {
    pub encrypted_access_token: String,
    /// The cloud region the token signed in at. `None` for a connection to
    /// the operator's own server.
    pub region: Option<Region>,
}

/// The connect parameters.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConnectParams {
    access_token: Secret,
}

/// One sign-in: what the API takes, and what opens its answers.
struct SignedIn {
    bearer: Secret,
    organization_id: String,
    key: Key,
    /// When to sign in again.
    until: Instant,
}

/// Where a session's sign-in stands.
#[derive(Default)]
struct SignIn {
    /// The sign-in in use.
    current: Option<Arc<SignedIn>>,
    /// The last sign-in failed with this, and is not tried again before
    /// this time.
    resting: Option<(SourceError, Instant)>,
}

struct BwSession {
    token: AccessToken,
    endpoints: Endpoints,
    /// Held across a sign-in, so a burst of first requests signs in once,
    /// whether it works or fails.
    signed_in: tokio::sync::Mutex<SignIn>,
    /// When the connection last passed a check, for `status`.
    checked_ok: Mutex<Option<Instant>>,
    /// The levels browsed lately, names only.
    listings: Listings,
}

impl SessionState for BwSession {
    fn same_connection(&self, other: &Self) -> bool {
        self.token == other.token && self.endpoints == other.endpoints
    }
}

impl BwSession {
    fn new(token: AccessToken, endpoints: Endpoints, signed_in: Option<SignedIn>) -> Self {
        Self {
            token,
            endpoints,
            signed_in: tokio::sync::Mutex::new(SignIn {
                current: signed_in.map(Arc::new),
                resting: None,
            }),
            checked_ok: Mutex::new(None),
            listings: Listings::default(),
        }
    }

    /// The sign-in in use, or a new one when there is none or it is about
    /// to end. A sign-in that failed is not tried again for
    /// [`SIGN_IN_REST`]: its answer stands until then.
    async fn signed_in(&self) -> Result<Arc<SignedIn>, SourceError> {
        let mut slot = self.signed_in.lock().await;
        let now = Instant::now();
        if let Some(current) = slot.current.as_ref().filter(|s| now < s.until) {
            return Ok(Arc::clone(current));
        }
        slot.current = None;
        if let Some((error, _)) = slot.resting.filter(|(_, until)| now < *until) {
            return Err(error);
        }
        match sign_in(&self.endpoints, &self.token).await {
            Ok(fresh) => {
                let fresh = Arc::new(fresh);
                *slot = SignIn {
                    current: Some(Arc::clone(&fresh)),
                    resting: None,
                };
                Ok(fresh)
            }
            Err(error) => {
                slot.resting = Some((error, Instant::now() + SIGN_IN_REST));
                Err(error)
            }
        }
    }

    /// Drop `used` if it is still the sign-in in use, so the next call
    /// signs in again and a newer sign-in is left alone.
    async fn signed_out(&self, used: &Arc<SignedIn>) {
        let mut slot = self.signed_in.lock().await;
        if slot.current.as_ref().is_some_and(|s| Arc::ptr_eq(s, used)) {
            slot.current = None;
        }
    }

    /// One read of the API. A bearer the API no longer knows (it ended
    /// early, or the server restarted) is replaced once and the read tried
    /// again.
    async fn call<T, F, Fut>(&self, ask: F) -> Result<T, SourceError>
    where
        F: Fn(Arc<SignedIn>) -> Fut,
        Fut: Future<Output = Result<T, BwError>>,
    {
        let signed = self.signed_in().await?;
        match ask(Arc::clone(&signed)).await {
            Err(BwError::SignedOut) => {
                self.signed_out(&signed).await;
                let again = self.signed_in().await?;
                ask(again).await.map_err(read_error)
            }
            answer => answer.map_err(read_error),
        }
    }

    /// The value of one secret, opened.
    async fn value(&self, secret_id: &str) -> Result<Secret, SourceError> {
        let endpoints = &self.endpoints;
        self.call(|signed| async move {
            let sealed = api::secret_value(endpoints, &signed.bearer, secret_id).await?;
            Ok((signed, sealed))
        })
        .await
        .and_then(|(signed, sealed)| {
            // A value this client cannot open names nothing it can send.
            signed.key.open_text(&sealed).map_err(|_| {
                warn!("Bitwarden: a secret's value could not be opened");
                SourceError::NotFound
            })
        })
    }

    /// Whether the API still answers this connection: its lightest read.
    async fn check(&self) -> Result<(), SourceError> {
        let endpoints = &self.endpoints;
        self.call(|signed| async move {
            api::projects(endpoints, &signed.bearer, &signed.organization_id)
                .await
                .map(drop)
        })
        .await
    }

    /// The entries one level holds, asked of the API.
    async fn list(&self, parent: Parent<'_>) -> Result<Vec<SourceEntry>, SourceError> {
        match parent {
            Parent::Top => {
                let (signed, projects, secrets) = self.readable().await?;
                let shared = match secrets {
                    Ok(secrets) => api::outside(&secrets, &projects).next().is_some(),
                    // The projects are worth showing without it.
                    Err(error) if !projects.is_empty() => {
                        warn!(
                            ?error,
                            "Bitwarden: the secrets shared directly were not listed"
                        );
                        false
                    }
                    Err(error) => return Err(read_error(error)),
                };
                let mut entries = by_name(
                    projects
                        .iter()
                        .filter_map(|p| project_entry(&signed.key, &p.id, &p.name)),
                );
                entries.extend(shared.then(|| folder(SHARED_ID, SHARED_NAME)));
                Ok(entries)
            }
            Parent::Shared => {
                let (signed, projects, secrets) = self.readable().await?;
                let secrets = secrets.map_err(read_error)?;
                Ok(by_name(
                    api::outside(&secrets, &projects)
                        .filter_map(|s| secret_entry(&signed.key, &s.id, &s.key)),
                ))
            }
            Parent::Project(project) => {
                let endpoints = &self.endpoints;
                let (signed, secrets) = self
                    .call(|signed| async move {
                        let listed =
                            api::project_secrets(endpoints, &signed.bearer, project).await?;
                        Ok((signed, listed))
                    })
                    .await?;
                Ok(by_name(
                    secrets
                        .iter()
                        .filter_map(|s| secret_entry(&signed.key, &s.id, &s.key)),
                ))
            }
        }
    }

    /// Everything the machine account can read: the projects, and beside
    /// them what asking for every secret answered.
    async fn readable(&self) -> Result<Readable, SourceError> {
        let endpoints = &self.endpoints;
        self.call(|signed| async move {
            let (projects, secrets) = tokio::join!(
                api::projects(endpoints, &signed.bearer, &signed.organization_id),
                api::secrets(endpoints, &signed.bearer, &signed.organization_id),
            );
            Ok((signed, projects?, secrets))
        })
        .await
    }
}

/// The sign-in used, the projects, and the secrets or why they were not
/// listed.
type Readable = (
    Arc<SignedIn>,
    Vec<SealedProject>,
    Result<Vec<SealedSecretName>, BwError>,
);

/// Sign in and open the organization key.
async fn sign_in(endpoints: &Endpoints, token: &AccessToken) -> Result<SignedIn, SourceError> {
    let answer = api::sign_in(endpoints, &token.client_id, &token.client_secret)
        .await
        .map_err(token_error)?;
    // A token whose second half does not open what its first half signed
    // in for is no use, and a kind of sealing this client does not read
    // fails closed the same way.
    let key = token
        .organization_key(&answer.encrypted_payload)
        .map_err(|_| {
            warn!("Bitwarden: the sign-in's organization key could not be opened");
            SourceError::Rejected
        })?;
    let margin = BEARER_MARGIN.min(answer.lifetime / 2);
    Ok(SignedIn {
        bearer: answer.bearer,
        organization_id: answer.organization_id,
        key,
        until: Instant::now() + (answer.lifetime - margin),
    })
}

/// Sign `token` in at the first of `homes` that accepts it. A token does
/// not say which region it is from, so a refusal moves on to the next. A
/// limited rate or an outage ends the search: it says nothing about the
/// token.
async fn first_home(
    homes: impl IntoIterator<Item = (Option<Region>, Endpoints)>,
    token: &AccessToken,
) -> Result<(Option<Region>, Endpoints, SignedIn), SourceError> {
    for (region, endpoints) in homes {
        match sign_in(&endpoints, token).await {
            Ok(signed) => return Ok((region, endpoints, signed)),
            Err(SourceError::Rejected) => {}
            Err(error) => return Err(error),
        }
    }
    Err(SourceError::Rejected)
}

/// A level as it is shown: by name, whatever the case. Bitwarden cannot
/// sort what it holds sealed, so its own order means nothing to a person.
fn by_name(entries: impl Iterator<Item = SourceEntry>) -> Vec<SourceEntry> {
    let mut entries: Vec<_> = entries.collect();
    entries.sort_by_cached_key(|entry| (entry.name.to_lowercase(), entry.id.clone()));
    entries
}

fn folder(id: impl Into<String>, name: impl Into<String>) -> SourceEntry {
    SourceEntry {
        id: id.into(),
        kind: EntryKind::Folder,
        name: name.into(),
        detail: None,
        source_ref: None,
    }
}

/// A project as an entry. One whose id is not a UUID or whose name cannot
/// be opened is left out.
fn project_entry(key: &Key, id: &str, sealed_name: &str) -> Option<SourceEntry> {
    let name = key.open_name(sealed_name).ok()?;
    is_uuid(id).then(|| folder(id.to_ascii_lowercase(), name))
}

/// A secret as an entry, with the reference a key stores. One whose
/// reference would not parse or whose name cannot be opened is left out.
fn secret_entry(key: &Key, id: &str, sealed_name: &str) -> Option<SourceEntry> {
    let id = id.to_ascii_lowercase();
    let source_ref = parse_ref(&format!("bw://{id}")).ok()?;
    let name = key.open_name(sealed_name).ok()?;
    Some(SourceEntry {
        id,
        kind: EntryKind::Field,
        name,
        detail: None,
        source_ref: Some(source_ref.as_str().to_string()),
    })
}

/// Where a listing starts, read from the opaque `parent` id.
#[derive(Debug, PartialEq, Eq)]
enum Parent<'a> {
    Top,
    Project(&'a str),
    /// The secrets shared with the machine account one by one.
    Shared,
}

impl<'a> Parent<'a> {
    /// A parent that is not an id this provider gave answers `NotFound`,
    /// as an unreadable one does.
    fn of(parent: Option<&'a str>) -> Result<Self, SourceError> {
        match parent {
            None => Ok(Self::Top),
            Some(SHARED_ID) => Ok(Self::Shared),
            Some(project) if is_uuid(project) => Ok(Self::Project(project)),
            Some(_) => Err(SourceError::NotFound),
        }
    }
}

/// What a failed sign-in means: a refused token, or a limited rate or an
/// outage, which say nothing about the token.
fn token_error(error: BwError) -> SourceError {
    match error {
        BwError::Refused => SourceError::Rejected,
        BwError::RateLimited => SourceError::RateLimited,
        BwError::SignedOut | BwError::NotFound | BwError::Unavailable => SourceError::Unavailable,
    }
}

/// What a failed read means. The sign-in passed, so a refusal names
/// something that cannot be read.
fn read_error(error: BwError) -> SourceError {
    match error {
        BwError::NotFound => SourceError::NotFound,
        BwError::RateLimited => SourceError::RateLimited,
        // A bearer refused right after a fresh sign-in is the server's
        // trouble, not the token's.
        BwError::SignedOut | BwError::Refused | BwError::Unavailable => SourceError::Unavailable,
    }
}

fn problem_of(error: SourceError) -> Problem {
    match error {
        SourceError::Rejected => Problem::Rejected,
        _ => Problem::Unavailable,
    }
}

pub struct BitwardenSourceProvider {
    config: BitwardenConfig,
    pool: PgPool,
    crypto: Arc<CryptoService>,
    sessions: Sessions<BwSession>,
}

impl BitwardenSourceProvider {
    pub fn new(config: BitwardenConfig, pool: PgPool, crypto: Arc<CryptoService>) -> Self {
        let sessions = Sessions::new(PROVIDER, pool.clone(), crate::value_cache::ttl_from_env());
        Self {
            config,
            pool,
            crypto,
            sessions,
        }
    }

    /// The vault's session, or `None` when it has no Bitwarden connection.
    async fn session(&self, vault_id: &str) -> Result<Option<Arc<Live<BwSession>>>, SourceError> {
        self.sessions
            .get_or_load(vault_id, || self.load(vault_id))
            .await
    }

    async fn connected(&self, vault_id: &str) -> Result<Arc<Live<BwSession>>, SourceError> {
        self.session(vault_id)
            .await?
            .ok_or(SourceError::NotConnected)
    }

    /// Read the row and open its token. Answers the row's generation too. A
    /// row that holds no access token (one from before access tokens, or one
    /// this gateway has no server for) reads as refused: it works again once
    /// connected again.
    async fn load(
        &self,
        vault_id: &str,
    ) -> Result<Option<(BwSession, ExternalSourceGeneration)>, SourceError> {
        let row = db::find_external_source(&self.pool, vault_id, PROVIDER)
            .await
            .map_err(|e| {
                warn!(vault_id, error = %e, "Bitwarden: could not read the connection");
                SourceError::Unavailable
            })?;
        let Some(row) = row else { return Ok(None) };
        let connection: BitwardenConnection = row
            .connection_data
            .and_then(|data| serde_json::from_value(data).ok())
            .ok_or_else(|| {
                warn!(
                    vault_id,
                    "Bitwarden: the connection holds no access token; connect it again"
                );
                SourceError::Rejected
            })?;
        let endpoints = self.config.endpoints(connection.region).ok_or_else(|| {
            warn!(
                vault_id,
                "Bitwarden: the connection was made for a server that is not set"
            );
            SourceError::Rejected
        })?;
        let owner = owners::EXTERNAL_SOURCE_BITWARDEN_TOKEN.owner(&row.organization_id, &row.id);
        let token = self
            .crypto
            .decrypt(&connection.encrypted_access_token, &owner)
            .await
            .map_err(|e| {
                warn!(vault_id, error = %e, "Bitwarden: the token could not be opened");
                SourceError::Unavailable
            })?;
        let token = AccessToken::read(&token).map_err(|_| {
            warn!(
                vault_id,
                "Bitwarden: the stored token is not an access token"
            );
            SourceError::Rejected
        })?;
        Ok(Some((
            BwSession::new(token, endpoints, None),
            row.generation,
        )))
    }

    /// Whether the session's connection passes a check now, trusted for
    /// [`STATUS_OK_TTL`] after one does. The check is one call with the
    /// bearer in use, and no sign-in unless it ended.
    async fn live_problem(&self, live: &Live<BwSession>) -> Option<Problem> {
        let now = Instant::now();
        if let Some(error) = live.values.resting(now) {
            return Some(problem_of(error));
        }
        let fresh = live
            .state
            .checked_ok
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some_and(|at| now.duration_since(at) < STATUS_OK_TTL);
        if fresh {
            return None;
        }
        match live.state.check().await {
            Ok(()) => {
                live.values.recovered();
                *live
                    .state
                    .checked_ok
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Instant::now());
                None
            }
            Err(error) => {
                live.values.rest(error, Instant::now());
                Some(problem_of(error))
            }
        }
    }
}

#[async_trait]
impl SourceProvider for BitwardenSourceProvider {
    fn id(&self) -> &'static str {
        PROVIDER
    }

    fn parse_ref(&self, raw: &str) -> Result<SourceRef, InvalidRef> {
        parse_ref(raw)
    }

    async fn connect(
        &self,
        vault_id: &str,
        params: &serde_json::Value,
    ) -> Result<Connected, SourceError> {
        let params = ConnectParams::deserialize(params).map_err(|_| SourceError::InvalidParams)?;
        let text = params.access_token;
        // Text that is not a token is refused here, and never sent anywhere.
        let token = AccessToken::read(&text).map_err(|_| SourceError::Rejected)?;
        let (region, endpoints, signed) = first_home(self.config.homes(), &token).await?;

        let unavailable = |e: anyhow::Error| {
            warn!(vault_id, error = %e, "Bitwarden: could not store the connection");
            SourceError::Unavailable
        };
        let (org_id, row_id) = db::find_external_source_owner(&self.pool, vault_id, PROVIDER)
            .await
            .map_err(unavailable)?
            .ok_or(SourceError::NotFound)?;
        let encrypted = self
            .crypto
            .encrypt(
                text.expose(),
                &owners::EXTERNAL_SOURCE_BITWARDEN_TOKEN.owner(&org_id, &row_id),
            )
            .await
            .map_err(unavailable)?;
        let data = serde_json::to_value(BitwardenConnection {
            encrypted_access_token: encrypted,
            region,
        })
        .map_err(|e| unavailable(e.into()))?;
        let generation = db::upsert_external_source(
            &self.pool,
            &row_id,
            vault_id,
            PROVIDER,
            "paired",
            Some(&data),
        )
        .await
        .map_err(unavailable)?;

        // This instance keeps the sign-in it just made, so the first read
        // does not sign in again. Every other instance drops its copy on
        // its next use, when the row's new generation no longer matches.
        self.sessions.install(
            vault_id,
            BwSession::new(token, endpoints, Some(signed)),
            generation,
        );
        Ok(Connected { name: None })
    }

    async fn status(&self, vault_id: &str) -> SourceStatus {
        match self.session(vault_id).await {
            Ok(Some(live)) => match self.live_problem(&live).await {
                None => SourceStatus::CONNECTED,
                Some(problem) => SourceStatus::with_problem(problem),
            },
            Ok(None) => SourceStatus::with_problem(Problem::NotConnected),
            Err(error) => SourceStatus::with_problem(problem_of(error)),
        }
    }

    async fn disconnect(&self, vault_id: &str) {
        self.sessions.remove(vault_id);
    }

    async fn resolve(&self, vault_id: &str, source_ref: &SourceRef) -> Result<Secret, SourceError> {
        let live = self.connected(vault_id).await?;
        let fetch = || live.state.value(secret_id(source_ref));
        self.sessions
            .read(vault_id, &live, source_ref, || self.load(vault_id), fetch)
            .await
    }

    fn forget_value(&self, vault_id: &str, source_ref: &SourceRef) {
        if let Some(live) = self.sessions.peek(vault_id) {
            live.values.forget(source_ref);
        }
    }

    async fn entries(
        &self,
        vault_id: &str,
        parent: Option<&str>,
    ) -> Result<Arc<[SourceEntry]>, SourceError> {
        let level = Parent::of(parent)?;
        let live = self.connected(vault_id).await?;
        live.state
            .listings
            .get_or_list(parent.unwrap_or_default(), &live.values, || {
                live.state.list(level)
            })
            .await
    }
}

#[cfg(test)]
#[path = "bitwarden_tests.rs"]
mod tests;

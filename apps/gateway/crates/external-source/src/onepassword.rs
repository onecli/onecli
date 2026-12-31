//! 1Password as a source.
//!
//! The connection is a service account token, sealed in the vault's
//! `external_sources` row. A key with `value_source = "onepassword"` holds an
//! `op://<vault>/<item>/[<section>/]<field>` reference that resolves through
//! its vault's token. The SDK work runs in the API ([`onepassword_api`]); the
//! gateway holds the token and the values it read ([`crate::session`]).
//!
//! Browsing goes vaults, then items, then fields, by id, so a key keeps
//! working after a rename in 1Password.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use crypto::{owners, CryptoService, Secret};
use dashmap::DashMap;
use db::ExternalSourceGeneration;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use tokio::time::Instant;
use tracing::warn;

use crate::onepassword_api::{self, OpError};
use crate::session::{Live, SessionState, Sessions};
use crate::single_flight::SingleFlight;
use crate::source_ref::{is_dot_segment, segments_after};
use crate::value_cache::ValueCache;
use crate::{
    Connected, EntryKind, EntryQuery, InvalidRef, Problem, SourceEntry, SourceError,
    SourceProvider, SourceRef, SourceStatus,
};

pub const PROVIDER: &str = "onepassword";
/// The longest reference, in bytes.
const MAX_REF_BYTES: usize = 1024;
/// The longest segment, in characters.
const MAX_SEGMENT_CHARS: usize = 256;
/// How long a passed token check is trusted by `status`.
const STATUS_OK_TTL: Duration = Duration::from_secs(30);

/// `raw` when it is `op://` and three or four segments, each 1 to 256
/// characters, not `.` or `..`, with no control character, `?` or `#`; at
/// most 1024 bytes in all.
pub fn parse_ref(raw: &str) -> Result<SourceRef, InvalidRef> {
    if raw.len() > MAX_REF_BYTES {
        return Err(InvalidRef);
    }
    let segments = segments_after(raw, "op").ok_or(InvalidRef)?;
    let mut count = 0;
    for segment in segments {
        count += 1;
        if count > 4 || !segment_ok(segment) {
            return Err(InvalidRef);
        }
    }
    if count < 3 {
        return Err(InvalidRef);
    }
    Ok(SourceRef::checked(raw))
}

fn segment_ok(segment: &str) -> bool {
    !segment.is_empty()
        && segment.chars().count() <= MAX_SEGMENT_CHARS
        && !is_dot_segment(segment)
        && !segment
            .chars()
            .any(|c| c.is_ascii_control() || c == '?' || c == '#')
}

/// Kept in `external_sources.connection_data`. Rows written by older
/// versions may carry more keys; serde ignores them.
///
/// No `Debug` and no `Clone`: it carries only a credential.
#[derive(Serialize, Deserialize)]
pub struct OnePasswordConfig {
    pub encrypted_service_account_token: String,
}

/// The connect parameters.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConnectParams {
    service_account_token: Secret,
}

struct OpSession {
    token: Secret,
    generation: ExternalSourceGeneration,
    /// When the token last passed a check, for `status`.
    checked_ok: Mutex<Option<Instant>>,
    /// The levels browsed lately, names only.
    listings: Listings,
}

impl SessionState for OpSession {
    fn generation(&self) -> Option<ExternalSourceGeneration> {
        Some(self.generation)
    }
}

impl OpSession {
    fn token(&self) -> &str {
        self.token.expose()
    }
}

pub struct OnePasswordSourceProvider {
    pool: PgPool,
    crypto: Arc<CryptoService>,
    sessions: Sessions<OpSession>,
}

impl OnePasswordSourceProvider {
    pub fn new(pool: PgPool, crypto: Arc<CryptoService>) -> Self {
        let sessions = Sessions::new(PROVIDER, pool.clone(), crate::value_cache::ttl_from_env());
        Self {
            pool,
            crypto,
            sessions,
        }
    }

    /// The vault's session, or `None` when it has no 1Password connection.
    async fn session(&self, vault_id: &str) -> Result<Option<Arc<Live<OpSession>>>, SourceError> {
        self.sessions
            .get_or_load(vault_id, || self.load(vault_id))
            .await
    }

    async fn connected(&self, vault_id: &str) -> Result<Arc<Live<OpSession>>, SourceError> {
        self.session(vault_id)
            .await?
            .ok_or(SourceError::NotConnected)
    }

    /// Read the row and open its token.
    async fn load(&self, vault_id: &str) -> Result<Option<OpSession>, SourceError> {
        let row = db::find_external_source(&self.pool, vault_id, PROVIDER)
            .await
            .map_err(|e| {
                warn!(vault_id, error = %e, "1Password: could not read the connection");
                SourceError::Unavailable
            })?;
        let Some(row) = row else { return Ok(None) };
        let config: OnePasswordConfig = row
            .connection_data
            .and_then(|data| serde_json::from_value(data).ok())
            .ok_or_else(|| {
                warn!(
                    vault_id,
                    "1Password: the connection holds no readable token"
                );
                SourceError::Unavailable
            })?;
        let owner = owners::EXTERNAL_SOURCE_ONEPASSWORD_TOKEN.owner(&row.organization_id, &row.id);
        let token = self
            .crypto
            .decrypt(&config.encrypted_service_account_token, &owner)
            .await
            .map_err(|e| {
                warn!(vault_id, error = %e, "1Password: the token could not be opened");
                SourceError::Unavailable
            })?;
        Ok(Some(OpSession {
            token,
            generation: row.generation,
            checked_ok: Mutex::new(None),
            listings: Listings::default(),
        }))
    }

    /// Whether the session's token passes a check now, trusted for
    /// [`STATUS_OK_TTL`] after one does.
    async fn live_problem(&self, live: &Live<OpSession>) -> Option<Problem> {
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
        match onepassword_api::validate(live.state.token()).await {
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
                let error = token_error(error);
                live.values.rest(error, Instant::now());
                Some(problem_of(error))
            }
        }
    }
}

/// What a failed token check means: a refused token, or a limited rate or
/// an outage, which say nothing about the token.
fn token_error(error: OpError) -> SourceError {
    match error {
        OpError::Refused => SourceError::Rejected,
        OpError::RateLimited => SourceError::RateLimited,
        OpError::Unavailable => SourceError::Unavailable,
    }
}

/// What a refused read means: the token passed when connected, so a refusal
/// names something that cannot be read.
fn read_error(error: OpError) -> SourceError {
    match error {
        OpError::Refused => SourceError::NotFound,
        OpError::RateLimited => SourceError::RateLimited,
        OpError::Unavailable => SourceError::Unavailable,
    }
}

fn problem_of(error: SourceError) -> Problem {
    match error {
        SourceError::Rejected => Problem::Rejected,
        _ => Problem::Unavailable,
    }
}

#[async_trait]
impl SourceProvider for OnePasswordSourceProvider {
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
        let token = params.service_account_token;
        onepassword_api::validate(token.expose())
            .await
            .map_err(token_error)?;

        let unavailable = |e: anyhow::Error| {
            warn!(vault_id, error = %e, "1Password: could not store the connection");
            SourceError::Unavailable
        };
        let (org_id, row_id) = db::find_external_source_owner(&self.pool, vault_id, PROVIDER)
            .await
            .map_err(unavailable)?
            .ok_or(SourceError::NotFound)?;
        let encrypted = self
            .crypto
            .encrypt(
                token.expose(),
                &owners::EXTERNAL_SOURCE_ONEPASSWORD_TOKEN.owner(&org_id, &row_id),
            )
            .await
            .map_err(unavailable)?;
        let data = serde_json::to_value(OnePasswordConfig {
            encrypted_service_account_token: encrypted,
        })
        .map_err(|e| unavailable(e.into()))?;
        db::upsert_external_source(
            &self.pool,
            &row_id,
            vault_id,
            PROVIDER,
            "paired",
            Some(&data),
        )
        .await
        .map_err(unavailable)?;

        // This instance drops its copy now; every other one on its next use,
        // when the row's new generation no longer matches.
        self.sessions.remove(vault_id);
        Ok(Connected { name: None })
    }

    async fn status(&self, vault_id: &str) -> SourceStatus {
        match self.session(vault_id).await {
            Ok(Some(live)) => match self.live_problem(&live).await {
                None => SourceStatus::CONNECTED,
                Some(problem) => SourceStatus::with_problem(problem),
            },
            Ok(None) => SourceStatus::with_problem(Problem::NotConnected),
            Err(_) => SourceStatus::with_problem(Problem::Unavailable),
        }
    }

    async fn disconnect(&self, vault_id: &str) {
        self.sessions.remove(vault_id);
    }

    async fn resolve(&self, vault_id: &str, source_ref: &SourceRef) -> Result<Secret, SourceError> {
        let live = self.connected(vault_id).await?;
        self.sessions
            .read(vault_id, &live, source_ref, || async {
                onepassword_api::resolve(live.state.token(), source_ref.as_str())
                    .await
                    .map_err(read_error)
            })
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
        query: EntryQuery<'_>,
    ) -> Result<Vec<SourceEntry>, SourceError> {
        if query.search.is_some() {
            return Err(SourceError::NotSupported);
        }
        let parent = Parent::of(query.parent)?;
        let live = self.connected(vault_id).await?;
        let token = live.state.token();
        live.state
            .listings
            .get_or_list(query.parent.unwrap_or_default(), &live.values, || {
                list(token, parent)
            })
            .await
    }
}

/// The entries one level holds, asked of the API.
async fn list(token: &str, parent: Parent<'_>) -> Result<Vec<SourceEntry>, SourceError> {
    match parent {
        Parent::Top => {
            let vaults = onepassword_api::list_vaults(token)
                .await
                .map_err(read_error)?;
            Ok(vaults
                .into_iter()
                .map(|v| SourceEntry {
                    id: v.id,
                    kind: EntryKind::Folder,
                    name: v.title,
                    detail: None,
                    source_ref: None,
                })
                .collect())
        }
        Parent::Vault(vault) => {
            let items = onepassword_api::list_items(token, vault)
                .await
                .map_err(read_error)?;
            Ok(items
                .into_iter()
                .map(|i| SourceEntry {
                    id: format!("{vault}/{}", i.id),
                    kind: EntryKind::Item,
                    name: i.title,
                    detail: Some(i.category),
                    source_ref: None,
                })
                .collect())
        }
        Parent::Item(vault, item) => {
            let listed = onepassword_api::list_fields(token, vault, item)
                .await
                .map_err(read_error)?;
            Ok(field_entries(vault, item, listed))
        }
    }
}

/// How long a listed level is kept.
const LISTING_TTL: Duration = Duration::from_secs(60);

/// The levels a session listed lately, by parent id: names only, kept for
/// [`LISTING_TTL`], so paging and searching a level the API filters itself
/// is one list call, not one per page or keystroke. A failure is never
/// kept. They go with their session.
#[derive(Default)]
struct Listings {
    kept: DashMap<Box<str>, (Instant, Arc<[SourceEntry]>)>,
    in_flight: SingleFlight,
}

impl Listings {
    /// One level: the listing kept in the window, else one call to `list`
    /// at a time. The session's rest ([`ValueCache`]) holds here as for a
    /// read: no call while it rests, and a limited or unreachable API
    /// starts one.
    async fn get_or_list<F, Fut>(
        &self,
        parent: &str,
        values: &ValueCache,
        list: F,
    ) -> Result<Vec<SourceEntry>, SourceError>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Vec<SourceEntry>, SourceError>>,
    {
        if let Some(kept) = self.fresh(parent) {
            return Ok(kept);
        }
        let _turn = self.in_flight.turn(parent).await;
        if let Some(kept) = self.fresh(parent) {
            return Ok(kept);
        }
        // Inside the turn, so a listing that waited behind one that started
        // a rest does not call either.
        if let Some(error) = values.resting(Instant::now()) {
            return Err(error);
        }
        let listed = list().await.inspect_err(|error| {
            if matches!(error, SourceError::RateLimited | SourceError::Unavailable) {
                values.rest(*error, Instant::now());
            }
        })?;
        let now = Instant::now();
        self.kept
            .retain(|_, (at, _)| now.duration_since(*at) < LISTING_TTL);
        self.kept
            .insert(parent.into(), (now, listed.as_slice().into()));
        Ok(listed)
    }

    fn fresh(&self, parent: &str) -> Option<Vec<SourceEntry>> {
        let entry = self.kept.get(parent)?;
        let (at, listed) = &*entry;
        (Instant::now().duration_since(*at) < LISTING_TTL).then(|| listed.to_vec())
    }
}

/// Where a listing starts, read from the opaque `parent` id.
#[derive(Debug, PartialEq, Eq)]
enum Parent<'a> {
    Top,
    Vault(&'a str),
    Item(&'a str, &'a str),
}

impl<'a> Parent<'a> {
    /// A parent that is not an id this provider gave answers `NotFound`,
    /// as an unreadable one does.
    fn of(parent: Option<&'a str>) -> Result<Self, SourceError> {
        let Some(parent) = parent else {
            return Ok(Self::Top);
        };
        let mut parts = parent.split('/');
        let parsed = match (parts.next(), parts.next(), parts.next()) {
            (Some(vault), None, None) => Self::Vault(vault),
            (Some(vault), Some(item), None) => Self::Item(vault, item),
            _ => return Err(SourceError::NotFound),
        };
        let ok = match parsed {
            Self::Vault(vault) => segment_ok(vault),
            Self::Item(vault, item) => segment_ok(vault) && segment_ok(item),
            Self::Top => true,
        };
        ok.then_some(parsed).ok_or(SourceError::NotFound)
    }
}

/// An item's fields as entries, each with the reference a key stores. A
/// field whose reference would not parse is left out.
fn field_entries(
    vault: &str,
    item: &str,
    listed: onepassword_api::OpItemFields,
) -> Vec<SourceEntry> {
    listed
        .fields
        .into_iter()
        .filter_map(|field| {
            let source_ref = parse_ref(&format!("op://{vault}/{item}/{}", field.id)).ok()?;
            let section = field.section_id.as_deref().and_then(|id| {
                listed
                    .sections
                    .iter()
                    .find(|s| s.id == id && !s.title.is_empty())
            });
            let detail = match section {
                Some(section) => format!("{} \u{b7} {}", field.field_type, section.title),
                None => field.field_type,
            };
            Some(SourceEntry {
                id: field.id,
                kind: EntryKind::Field,
                name: field.title,
                detail: Some(detail),
                source_ref: Some(source_ref.as_str().to_string()),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::onepassword_api::{OpField, OpItemFields, OpSection};

    #[test]
    fn config_round_trip_ignores_older_keys() {
        let json = serde_json::json!({
            "encrypted_service_account_token": "iv:tag:ct",
            "mappings": { "api.example.com": "op://v/i/f" },
        });
        let config: OnePasswordConfig = serde_json::from_value(json).unwrap();
        assert_eq!(config.encrypted_service_account_token, "iv:tag:ct");
    }

    #[test]
    fn connect_params_take_the_token_and_nothing_else() {
        assert!(
            ConnectParams::deserialize(&serde_json::json!({ "serviceAccountToken": "ops_x" }))
                .is_ok()
        );
        for bad in [
            serde_json::json!({}),
            serde_json::json!({ "service_account_token": "ops_x" }),
            serde_json::json!({ "serviceAccountToken": "ops_x", "extra": 1 }),
            serde_json::json!({ "serviceAccountToken": 1 }),
        ] {
            assert!(ConnectParams::deserialize(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_parent_is_a_vault_or_a_vault_and_item() {
        assert_eq!(Parent::of(None), Ok(Parent::Top));
        assert_eq!(Parent::of(Some("v1")), Ok(Parent::Vault("v1")));
        assert_eq!(Parent::of(Some("v1/i1")), Ok(Parent::Item("v1", "i1")));
        for bad in ["", "/", "v1/", "/i1", "v1/i1/f1", "..", "v1/..", "v1/i?x"] {
            assert_eq!(Parent::of(Some(bad)), Err(SourceError::NotFound), "{bad}");
        }
    }

    #[test]
    fn fields_carry_their_reference_and_section() {
        let listed = OpItemFields {
            fields: vec![
                OpField {
                    id: "credential".into(),
                    title: "API key".into(),
                    field_type: "Concealed".into(),
                    section_id: None,
                },
                OpField {
                    id: "f2".into(),
                    title: "Host".into(),
                    field_type: "Text".into(),
                    section_id: Some("s1".into()),
                },
                OpField {
                    id: "bad#id".into(),
                    title: "Unusable".into(),
                    field_type: "Text".into(),
                    section_id: None,
                },
            ],
            sections: vec![OpSection {
                id: "s1".into(),
                title: "Server".into(),
            }],
        };
        let entries = field_entries("v1", "i1", listed);
        assert_eq!(
            entries.len(),
            2,
            "a field with no valid reference is left out"
        );
        assert_eq!(
            entries[0].source_ref.as_deref(),
            Some("op://v1/i1/credential")
        );
        assert_eq!(entries[0].detail.as_deref(), Some("Concealed"));
        assert_eq!(entries[1].detail.as_deref(), Some("Text \u{b7} Server"));
        assert!(entries.iter().all(|e| e.kind == EntryKind::Field));
    }

    #[test]
    fn errors_map_by_where_they_happen() {
        // A limited rate or an outage never reads as a refused token: not
        // when connecting, not in a status.
        assert_eq!(
            problem_of(token_error(OpError::RateLimited)),
            Problem::Unavailable
        );
        assert_eq!(problem_of(token_error(OpError::Refused)), Problem::Rejected);
        assert_eq!(token_error(OpError::Refused), SourceError::Rejected);
        assert_eq!(read_error(OpError::Refused), SourceError::NotFound);
        for map in [token_error, read_error] {
            assert_eq!(map(OpError::RateLimited), SourceError::RateLimited);
            assert_eq!(map(OpError::Unavailable), SourceError::Unavailable);
        }
    }

    fn entry(name: &str) -> SourceEntry {
        SourceEntry {
            id: name.into(),
            kind: EntryKind::Item,
            name: name.into(),
            detail: None,
            source_ref: None,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_level_is_listed_once_per_window_and_a_failure_is_not_kept() {
        let listings = Listings::default();
        let asked = std::sync::atomic::AtomicUsize::new(0);
        let list = |answer: Result<&'static str, SourceError>| {
            let asked = &asked;
            move || async move {
                asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(20)).await;
                answer.map(|name| vec![entry(name)])
            }
        };
        let count = || asked.load(std::sync::atomic::Ordering::SeqCst);

        // A burst of pages or keystrokes: one list call.
        let values = ValueCache::new(Duration::from_secs(60));
        let pages = futures_util::future::join_all(
            (0..5).map(|_| listings.get_or_list("v1", &values, list(Ok("one")))),
        )
        .await;
        assert!(pages
            .iter()
            .all(|p| p.as_ref().is_ok_and(|e| e[0].name == "one")));
        assert_eq!(count(), 1);
        // Another level is its own call.
        listings
            .get_or_list("v2", &values, list(Ok("two")))
            .await
            .unwrap();
        assert_eq!(count(), 2);

        tokio::time::advance(LISTING_TTL + Duration::from_secs(1)).await;
        assert_eq!(
            listings
                .get_or_list("v1", &values, list(Err(SourceError::NotFound)))
                .await,
            Err(SourceError::NotFound)
        );
        assert_eq!(count(), 3);
        // The failure was not kept, and the stale listing is gone.
        assert_eq!(
            listings
                .get_or_list("v1", &values, list(Ok("again")))
                .await
                .unwrap()[0]
                .name,
            "again"
        );
        assert_eq!(count(), 4);
        assert_eq!(listings.kept.len(), 1, "expired levels are dropped");
    }

    #[tokio::test(start_paused = true)]
    async fn a_listing_keeps_the_sessions_rest() {
        use crate::value_cache::ERROR_COOLDOWN;
        let listings = Listings::default();
        let values = ValueCache::new(Duration::from_secs(60));
        let asked = std::sync::atomic::AtomicUsize::new(0);
        let list = |answer: Result<&'static str, SourceError>| {
            let asked = &asked;
            move || async move {
                asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(20)).await;
                answer.map(|name| vec![entry(name)])
            }
        };
        let count = || asked.load(std::sync::atomic::Ordering::SeqCst);

        // A limited API rests the session, and a listing that waited
        // behind that call does not call either.
        let (first, waiting) = tokio::join!(
            listings.get_or_list("v1", &values, list(Err(SourceError::RateLimited))),
            listings.get_or_list("v1", &values, list(Ok("one"))),
        );
        assert_eq!(first, Err(SourceError::RateLimited));
        assert_eq!(waiting, Err(SourceError::RateLimited));
        assert_eq!(count(), 1);
        assert_eq!(
            values.resting(Instant::now()),
            Some(SourceError::RateLimited)
        );
        // The rest holds for every level.
        assert_eq!(
            listings.get_or_list("v2", &values, list(Ok("two"))).await,
            Err(SourceError::RateLimited)
        );
        assert_eq!(count(), 1);

        // Once it ends, the API is asked again.
        tokio::time::advance(ERROR_COOLDOWN + Duration::from_secs(1)).await;
        assert_eq!(
            listings
                .get_or_list("v2", &values, list(Ok("two")))
                .await
                .unwrap()[0]
                .name,
            "two"
        );
        assert_eq!(count(), 2);

        // An unreachable API rests it too. A refusal does not.
        assert_eq!(
            listings
                .get_or_list("v3", &values, list(Err(SourceError::Unavailable)))
                .await,
            Err(SourceError::Unavailable)
        );
        assert_eq!(
            values.resting(Instant::now()),
            Some(SourceError::Unavailable)
        );
        tokio::time::advance(ERROR_COOLDOWN + Duration::from_secs(1)).await;
        assert_eq!(
            listings
                .get_or_list("v4", &values, list(Err(SourceError::NotFound)))
                .await,
            Err(SourceError::NotFound)
        );
        assert_eq!(values.resting(Instant::now()), None);
    }

    // ── Cross-instance revocation, over a real Postgres ─────────────────
    //
    // Two providers over one database stand in for two gateway instances.
    // Connecting dials the API, so these write the row the way `connect`
    // does and assert on what instance B serves.

    use crate::test_support::{seed_workspace, test_crypto, test_pool};
    use crate::ExternalSourceService;

    async fn write_connection(pool: &PgPool, crypto: &CryptoService, vault_id: &str, token: &str) {
        let (org_id, row_id) = db::find_external_source_owner(pool, vault_id, PROVIDER)
            .await
            .expect("owner")
            .expect("vault");
        let owner = owners::EXTERNAL_SOURCE_ONEPASSWORD_TOKEN.owner(&org_id, &row_id);
        let config = OnePasswordConfig {
            encrypted_service_account_token: crypto.encrypt(token, &owner).await.expect("encrypt"),
        };
        let data = serde_json::to_value(&config).expect("serialize");
        db::upsert_external_source(pool, &row_id, vault_id, PROVIDER, "paired", Some(&data))
            .await
            .expect("upsert");
    }

    async fn token_served(provider: &OnePasswordSourceProvider, vault_id: &str) -> Option<String> {
        provider
            .session(vault_id)
            .await
            .expect("load session")
            .map(|live| live.state.token().to_string())
    }

    #[tokio::test]
    async fn a_new_connection_on_another_instance_replaces_the_cached_token() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vop1").await;
        let crypto = test_crypto();
        let b = OnePasswordSourceProvider::new(pool.clone(), Arc::clone(&crypto));

        write_connection(&pool, &crypto, &vault, "token-one").await;
        assert_eq!(token_served(&b, &vault).await.as_deref(), Some("token-one"));

        write_connection(&pool, &crypto, &vault, "token-two").await;
        assert_eq!(token_served(&b, &vault).await.as_deref(), Some("token-two"));
    }

    #[tokio::test]
    async fn a_disconnect_on_another_instance_drops_the_cached_session() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vop2").await;
        let crypto = test_crypto();
        let a = Arc::new(OnePasswordSourceProvider::new(
            pool.clone(),
            Arc::clone(&crypto),
        ));
        let b = OnePasswordSourceProvider::new(pool.clone(), Arc::clone(&crypto));
        let service_a = ExternalSourceService::new(vec![a], pool.clone());

        write_connection(&pool, &crypto, &vault, "token-one").await;
        assert_eq!(token_served(&b, &vault).await.as_deref(), Some("token-one"));

        assert_eq!(service_a.disconnect(&vault, PROVIDER).await, Ok(true));
        assert_eq!(service_a.disconnect(&vault, PROVIDER).await, Ok(false));

        assert_eq!(token_served(&b, &vault).await, None);
        assert!(
            !b.sessions.holds(&vault),
            "the revoked token must not stay on B"
        );
        let source_ref = parse_ref("op://v/i/f").expect("a reference");
        assert_eq!(
            b.resolve(&vault, &source_ref).await.err(),
            Some(SourceError::NotConnected)
        );
    }

    #[tokio::test]
    async fn a_current_session_is_reused_not_reloaded() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vop3").await;
        let crypto = test_crypto();
        let b = OnePasswordSourceProvider::new(pool.clone(), Arc::clone(&crypto));

        write_connection(&pool, &crypto, &vault, "token-one").await;
        let first = b.session(&vault).await.expect("load").expect("session");
        let second = b.session(&vault).await.expect("load").expect("session");
        assert!(Arc::ptr_eq(&first, &second));
    }

    #[tokio::test]
    async fn a_disconnect_never_reaches_another_vaults_session() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault_x = seed_workspace(&pool, "vop5x").await;
        let vault_y = seed_workspace(&pool, "vop5y").await;
        let crypto = test_crypto();
        let a = Arc::new(OnePasswordSourceProvider::new(
            pool.clone(),
            Arc::clone(&crypto),
        ));
        let b = OnePasswordSourceProvider::new(pool.clone(), Arc::clone(&crypto));
        let service_a = ExternalSourceService::new(vec![a], pool.clone());

        write_connection(&pool, &crypto, &vault_x, "token-x").await;
        write_connection(&pool, &crypto, &vault_y, "token-y").await;
        let y_before = b.session(&vault_y).await.expect("load").expect("session");
        assert_eq!(token_served(&b, &vault_x).await.as_deref(), Some("token-x"));

        service_a
            .disconnect(&vault_x, PROVIDER)
            .await
            .expect("disconnect");

        assert_eq!(token_served(&b, &vault_x).await, None);
        let y_after = b.session(&vault_y).await.expect("load").expect("session");
        assert!(Arc::ptr_eq(&y_before, &y_after));
    }

    #[tokio::test]
    async fn a_database_error_fails_closed_and_keeps_the_session() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vop4").await;
        let crypto = test_crypto();
        write_connection(&pool, &crypto, &vault, "token-one").await;

        // B on its own pool, so closing it stands for B losing the database.
        let url = std::env::var("GATEWAY_TEST_DATABASE_URL").expect("url");
        let b_pool = db::create_pool(&url).await.expect("pool");
        let b = OnePasswordSourceProvider::new(b_pool.clone(), Arc::clone(&crypto));
        assert_eq!(token_served(&b, &vault).await.as_deref(), Some("token-one"));

        b_pool.close().await;
        assert!(
            matches!(b.session(&vault).await, Err(SourceError::Unavailable)),
            "an unverifiable session must not be served"
        );
        assert!(
            b.sessions.holds(&vault),
            "a database blip must not tear it down"
        );
    }
}

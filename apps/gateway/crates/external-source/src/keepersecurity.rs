//! Keeper Security as a source.
//!
//! The connection is a Keeper Secrets Manager (KSM) client config, sealed in
//! the vault's `external_sources` row. A key with
//! `value_source = "keepersecurity"` holds a
//! `keeper://<record-uid>/<field | custom_field>/<field>` reference (KSM
//! notation) that resolves through its vault's config. The SDK work runs in
//! the API ([`keepersecurity_api`]); the gateway holds the config and the
//! values it read ([`crate::session`]).
//!
//! Browsing goes records, then fields, by record uid, so a key keeps
//! working after a record is renamed in Keeper.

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

use crate::keepersecurity_api::{self, ConfigFormat, KeeperError};
use crate::session::{Live, SessionState, Sessions};
use crate::single_flight::SingleFlight;
use crate::source_ref::is_dot_segment;
use crate::value_cache::ValueCache;
use crate::{
    Connected, EntryKind, EntryQuery, InvalidRef, Problem, SourceEntry, SourceError,
    SourceProvider, SourceRef, SourceStatus,
};

pub const PROVIDER: &str = "keepersecurity";
/// The longest reference, in bytes.
const MAX_REF_BYTES: usize = 1024;
/// The longest record uid. Keeper's are 22 characters.
const MAX_UID_CHARS: usize = 64;
/// How long a passed config check is trusted by `status`.
const STATUS_OK_TTL: Duration = Duration::from_secs(30);
/// The selectors a key may read through: a record's standard and custom
/// fields.
const SELECTORS: [&str; 2] = ["field", "custom_field"];

/// `raw` when it is `keeper://<uid>/<selector>/<field>`: a uid of 1 to 64
/// letters, digits, `-` or `_`; a selector of `field` or `custom_field`; and
/// a field of KSM notation (it may hold escaped `/`, and `[i][key]` for one
/// part of a field) that is not `.` or `..` and holds no control character;
/// at most 1024 bytes in all.
pub fn parse_ref(raw: &str) -> Result<SourceRef, InvalidRef> {
    if raw.len() > MAX_REF_BYTES {
        return Err(InvalidRef);
    }
    let rest = raw.strip_prefix("keeper://").ok_or(InvalidRef)?;
    let (uid, rest) = rest.split_once('/').ok_or(InvalidRef)?;
    let (selector, field) = rest.split_once('/').ok_or(InvalidRef)?;
    let ok = uid_ok(uid)
        && SELECTORS.contains(&selector)
        && !field.is_empty()
        && !is_dot_segment(field)
        && !field.chars().any(|c| c.is_control());
    ok.then(|| SourceRef::checked(raw)).ok_or(InvalidRef)
}

fn uid_ok(uid: &str) -> bool {
    (1..=MAX_UID_CHARS).contains(&uid.len())
        && uid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Kept in `external_sources.connection_data`.
///
/// No `Debug` and no `Clone`: it carries only a credential.
#[derive(Serialize, Deserialize)]
pub struct KeeperSecurityConfig {
    pub encrypted_ksm_config: String,
}

/// How the connect parameters give the application.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
enum Method {
    /// A one-time access token, bound to a config here and then spent.
    OneTimeToken,
    /// A config, base64-encoded as Keeper exports it.
    Base64,
    /// A config as JSON.
    Json,
}

/// The connect parameters.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConnectParams {
    method: Method,
    value: Secret,
}

struct KeeperSession {
    config: Secret,
    generation: ExternalSourceGeneration,
    /// When the config last passed a check, for `status`.
    checked_ok: Mutex<Option<Instant>>,
    /// The levels browsed lately, names only.
    listings: Listings,
}

impl SessionState for KeeperSession {
    fn generation(&self) -> Option<ExternalSourceGeneration> {
        Some(self.generation)
    }
}

impl KeeperSession {
    fn config(&self) -> &str {
        self.config.expose()
    }
}

pub struct KeeperSecuritySourceProvider {
    pool: PgPool,
    crypto: Arc<CryptoService>,
    sessions: Sessions<KeeperSession>,
}

impl KeeperSecuritySourceProvider {
    pub fn new(pool: PgPool, crypto: Arc<CryptoService>) -> Self {
        let sessions = Sessions::new(PROVIDER, pool.clone(), crate::value_cache::ttl_from_env());
        Self {
            pool,
            crypto,
            sessions,
        }
    }

    /// The vault's session, or `None` when it has no Keeper connection.
    async fn session(
        &self,
        vault_id: &str,
    ) -> Result<Option<Arc<Live<KeeperSession>>>, SourceError> {
        self.sessions
            .get_or_load(vault_id, || self.load(vault_id))
            .await
    }

    async fn connected(&self, vault_id: &str) -> Result<Arc<Live<KeeperSession>>, SourceError> {
        self.session(vault_id)
            .await?
            .ok_or(SourceError::NotConnected)
    }

    /// Read the row and open its config.
    async fn load(&self, vault_id: &str) -> Result<Option<KeeperSession>, SourceError> {
        let row = db::find_external_source(&self.pool, vault_id, PROVIDER)
            .await
            .map_err(|e| {
                warn!(vault_id, error = %e, "Keeper: could not read the connection");
                SourceError::Unavailable
            })?;
        let Some(row) = row else { return Ok(None) };
        let stored: KeeperSecurityConfig = row
            .connection_data
            .and_then(|data| serde_json::from_value(data).ok())
            .ok_or_else(|| {
                warn!(vault_id, "Keeper: the connection holds no readable config");
                SourceError::Unavailable
            })?;
        let owner =
            owners::EXTERNAL_SOURCE_KEEPERSECURITY_CONFIG.owner(&row.organization_id, &row.id);
        let config = self
            .crypto
            .decrypt(&stored.encrypted_ksm_config, &owner)
            .await
            .map_err(|e| {
                warn!(vault_id, error = %e, "Keeper: the config could not be opened");
                SourceError::Unavailable
            })?;
        Ok(Some(KeeperSession {
            config,
            generation: row.generation,
            checked_ok: Mutex::new(None),
            listings: Listings::default(),
        }))
    }

    /// Whether the session's config passes a check now, trusted for
    /// [`STATUS_OK_TTL`] after one does.
    async fn live_problem(&self, live: &Live<KeeperSession>) -> Option<Problem> {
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
        match keepersecurity_api::validate(live.state.config()).await {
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
                let error = config_error(error);
                live.values.rest(error, Instant::now());
                Some(problem_of(error))
            }
        }
    }

    /// The config to store for `params`: a token is bound to one (spending
    /// it), a pasted config is checked with Keeper in the format given.
    async fn config_of(params: ConnectParams) -> Result<Secret, SourceError> {
        let value = params.value.expose().trim();
        if value.is_empty() {
            return Err(SourceError::InvalidParams);
        }
        let answer = match params.method {
            // Binding reads Keeper with the new config, so it is checked: a
            // second call could only fail the connect after the token is
            // spent.
            Method::OneTimeToken => keepersecurity_api::bind(value).await,
            Method::Base64 => {
                keepersecurity_api::validate_pasted(value, ConfigFormat::Base64).await
            }
            Method::Json => keepersecurity_api::validate_pasted(value, ConfigFormat::Json).await,
        };
        answer.map_err(config_error)
    }
}

/// What a failed config check means: a config or token Keeper refused, or
/// a limited rate or an outage, which say nothing about it.
fn config_error(error: KeeperError) -> SourceError {
    match error {
        KeeperError::Refused | KeeperError::AccessDenied => SourceError::Rejected,
        KeeperError::RateLimited => SourceError::RateLimited,
        KeeperError::Unavailable => SourceError::Unavailable,
    }
}

/// What a refused read means: the config passed when connected, so a
/// refusal names something that cannot be read. Keeper refusing the
/// application itself is the connection's problem, for every reference.
fn read_error(error: KeeperError) -> SourceError {
    match error {
        KeeperError::Refused => SourceError::NotFound,
        KeeperError::AccessDenied => SourceError::Rejected,
        KeeperError::RateLimited => SourceError::RateLimited,
        KeeperError::Unavailable => SourceError::Unavailable,
    }
}

fn problem_of(error: SourceError) -> Problem {
    match error {
        SourceError::Rejected => Problem::Rejected,
        _ => Problem::Unavailable,
    }
}

#[async_trait]
impl SourceProvider for KeeperSecuritySourceProvider {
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
        let config = Self::config_of(params).await?;

        let unavailable = |e: anyhow::Error| {
            warn!(vault_id, error = %e, "Keeper: could not store the connection");
            SourceError::Unavailable
        };
        let (org_id, row_id) = db::find_external_source_owner(&self.pool, vault_id, PROVIDER)
            .await
            .map_err(unavailable)?
            .ok_or(SourceError::NotFound)?;
        let encrypted = self
            .crypto
            .encrypt(
                config.expose(),
                &owners::EXTERNAL_SOURCE_KEEPERSECURITY_CONFIG.owner(&org_id, &row_id),
            )
            .await
            .map_err(unavailable)?;
        let data = serde_json::to_value(KeeperSecurityConfig {
            encrypted_ksm_config: encrypted,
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
                keepersecurity_api::resolve(live.state.config(), source_ref.as_str())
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
        let config = live.state.config();
        live.state
            .listings
            .get_or_list(query.parent.unwrap_or_default(), &live.values, || {
                list(config, parent)
            })
            .await
    }
}

/// The entries one level holds, asked of the API.
async fn list(config: &str, parent: Parent<'_>) -> Result<Vec<SourceEntry>, SourceError> {
    match parent {
        Parent::Top => {
            let records = keepersecurity_api::list_records(config)
                .await
                .map_err(read_error)?;
            Ok(records
                .into_iter()
                .filter(|r| uid_ok(&r.uid))
                .map(|r| SourceEntry {
                    id: r.uid,
                    kind: EntryKind::Item,
                    name: shown(&r.title),
                    detail: Some(shown(&match r.folder {
                        Some(folder) => format!("{} \u{b7} {folder}", r.record_type),
                        None => r.record_type,
                    })),
                    source_ref: None,
                })
                .collect())
        }
        Parent::Record(uid) => {
            let fields = keepersecurity_api::list_fields(config, uid)
                .await
                .map_err(read_error)?;
            Ok(field_entries(uid, fields))
        }
    }
}

/// A record's fields as entries, each with the reference a key stores. A
/// field whose reference would not parse, or is not in this record, is
/// left out.
///
/// A field's `id` is its record's uid and its place in the record, not its
/// reference: a reference may be longer than an entry id may be, and a
/// field is never listed into, so the id only tells rows apart.
fn field_entries(uid: &str, fields: Vec<keepersecurity_api::KeeperField>) -> Vec<SourceEntry> {
    let prefix = format!("keeper://{uid}/");
    fields
        .into_iter()
        .enumerate()
        .filter_map(|(index, field)| {
            if !field.source_ref.starts_with(&prefix) {
                return None;
            }
            let source_ref = parse_ref(&field.source_ref).ok()?;
            Some(SourceEntry {
                id: format!("{uid}/{index}"),
                kind: EntryKind::Field,
                name: shown(&field.label),
                detail: Some(shown(&field.field_type)),
                source_ref: Some(source_ref.as_str().to_string()),
            })
        })
        .collect()
}

/// The longest name or detail an entry carries, in characters: the API
/// refuses a whole listing with a longer one.
const MAX_SHOWN_CHARS: usize = 512;

/// `text` as an entry shows it: cut to [`MAX_SHOWN_CHARS`], ending in "…".
/// For display only: a reference is never cut.
fn shown(text: &str) -> String {
    if text.chars().count() <= MAX_SHOWN_CHARS {
        return text.to_string();
    }
    let mut cut: String = text.chars().take(MAX_SHOWN_CHARS - 1).collect();
    cut.push('\u{2026}');
    cut
}

/// How long a listed level is kept.
const LISTING_TTL: Duration = Duration::from_secs(60);

/// The levels a session listed lately, by parent id: names only, kept for
/// [`LISTING_TTL`], so paging and searching a level is one list call, not
/// one per page or keystroke. A failure is never kept. They go with their
/// session.
#[derive(Default)]
struct Listings {
    kept: DashMap<Box<str>, (Instant, Arc<[SourceEntry]>)>,
    in_flight: SingleFlight,
}

impl Listings {
    /// One level: the listing kept in the window, else one call to `list`
    /// at a time. The session's rest ([`ValueCache`]) holds here as for a
    /// read: no call while it rests, and a refused application, a limited
    /// rate or an unreachable API starts one.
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
            if matches!(
                error,
                SourceError::RateLimited | SourceError::Unavailable | SourceError::Rejected
            ) {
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
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum Parent<'a> {
    Top,
    Record(&'a str),
}

impl<'a> Parent<'a> {
    /// A parent that is not a record uid answers `NotFound`, as an
    /// unreadable one does.
    fn of(parent: Option<&'a str>) -> Result<Self, SourceError> {
        match parent {
            None => Ok(Self::Top),
            Some(uid) if uid_ok(uid) => Ok(Self::Record(uid)),
            Some(_) => Err(SourceError::NotFound),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keepersecurity_api::KeeperField;

    const UID: &str = "qnXEdBFVi2Gm1UFehAsjew";

    #[test]
    fn references_follow_ksm_notation() {
        for good in [
            format!("keeper://{UID}/field/password"),
            format!("keeper://{UID}/custom_field/API Key"),
            format!("keeper://{UID}/field/keyPair[0][privateKey]"),
            format!("keeper://{UID}/custom_field/a\\/b"),
        ] {
            assert_eq!(parse_ref(&good).map(|r| r.as_str().to_string()), Ok(good));
        }
        for bad in [
            "".to_string(),
            format!("op://{UID}/field/password"),
            format!("keeper://{UID}"),
            format!("keeper://{UID}/field"),
            format!("keeper://{UID}/field/"),
            format!("keeper://{UID}/title/x"),
            format!("keeper://{UID}/notes/x"),
            format!("keeper://{UID}/field/.."),
            format!("keeper://{UID}/field/a\nb"),
            "keeper://bad uid/field/password".to_string(),
            "keeper:///field/password".to_string(),
            format!("keeper://{}/field/password", "a".repeat(MAX_UID_CHARS + 1)),
            format!("keeper://{UID}/field/{}", "x".repeat(MAX_REF_BYTES)),
        ] {
            assert_eq!(parse_ref(&bad), Err(InvalidRef), "{bad:?}");
        }
    }

    #[test]
    fn connect_parameters_name_one_method_and_its_value() {
        for (method, expected) in [
            ("one_time_token", Method::OneTimeToken),
            ("base64", Method::Base64),
            ("json", Method::Json),
        ] {
            let params = ConnectParams::deserialize(serde_json::json!({
                "method": method,
                "value": "x",
            }))
            .expect("parameters");
            assert_eq!(params.method, expected);
        }
        for bad in [
            serde_json::json!({ "method": "token", "value": "x" }),
            serde_json::json!({ "method": "json" }),
            serde_json::json!({ "method": "json", "value": "x", "extra": 1 }),
            serde_json::json!({ "serviceAccountToken": "x" }),
        ] {
            assert!(ConnectParams::deserialize(bad.clone()).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn an_empty_value_is_refused_before_keeper_is_asked() {
        let params = ConnectParams::deserialize(serde_json::json!({
            "method": "one_time_token",
            "value": "   ",
        }))
        .unwrap();
        assert_eq!(
            KeeperSecuritySourceProvider::config_of(params).await.err(),
            Some(SourceError::InvalidParams)
        );
    }

    #[test]
    fn a_config_check_and_a_read_fail_differently() {
        assert_eq!(config_error(KeeperError::Refused), SourceError::Rejected);
        assert_eq!(read_error(KeeperError::Refused), SourceError::NotFound);
        for error in [config_error, read_error] {
            assert_eq!(error(KeeperError::AccessDenied), SourceError::Rejected);
            assert_eq!(error(KeeperError::RateLimited), SourceError::RateLimited);
            assert_eq!(error(KeeperError::Unavailable), SourceError::Unavailable);
        }
    }

    #[test]
    fn a_parent_is_the_top_or_a_record_uid() {
        assert_eq!(Parent::of(None), Ok(Parent::Top));
        assert_eq!(Parent::of(Some(UID)), Ok(Parent::Record(UID)));
        for bad in ["", "a/b", "../x", "with space"] {
            assert_eq!(Parent::of(Some(bad)), Err(SourceError::NotFound), "{bad}");
        }
    }

    #[test]
    fn fields_carry_their_reference_and_only_this_records() {
        let field = |r: &str| KeeperField {
            source_ref: r.into(),
            label: "Password".into(),
            field_type: "password".into(),
        };
        let entries = field_entries(
            UID,
            vec![
                field(&format!("keeper://{UID}/field/password")),
                field("keeper://OtherRecordUid/field/password"),
                field(&format!("keeper://{UID}/title/x")),
            ],
        );
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].kind, EntryKind::Field);
        assert_eq!(
            entries[0].source_ref.as_deref(),
            Some(format!("keeper://{UID}/field/password").as_str())
        );
    }

    // The API takes entry ids, names and details of at most 512 characters,
    // and refuses the whole listing for one longer.
    #[test]
    fn a_long_reference_or_label_still_lists() {
        let long_ref = format!("keeper://{UID}/custom_field/{}", "x".repeat(900));
        assert!(parse_ref(&long_ref).is_ok());
        let entries = field_entries(
            UID,
            vec![KeeperField {
                source_ref: long_ref.clone(),
                label: "y".repeat(2000),
                field_type: "text".into(),
            }],
        );
        let entry = &entries[0];
        assert!(entry.id.chars().count() <= 512);
        assert_eq!(entry.name.chars().count(), MAX_SHOWN_CHARS);
        assert!(entry.name.ends_with('\u{2026}'));
        // The reference is whole.
        assert_eq!(entry.source_ref.as_deref(), Some(long_ref.as_str()));
    }

    #[test]
    fn fields_of_one_record_have_distinct_ids() {
        let field = |name: &str| KeeperField {
            source_ref: format!("keeper://{UID}/custom_field/{name}"),
            label: name.into(),
            field_type: "text".into(),
        };
        let entries = field_entries(UID, vec![field("a"), field("b")]);
        assert_ne!(entries[0].id, entries[1].id);
    }

    /// A listing that answers `answer` and counts its calls.
    struct Lister {
        calls: std::sync::atomic::AtomicUsize,
    }

    impl Lister {
        fn new() -> Self {
            Self {
                calls: std::sync::atomic::AtomicUsize::new(0),
            }
        }

        async fn list(
            &self,
            answer: Result<&str, SourceError>,
        ) -> Result<Vec<SourceEntry>, SourceError> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            answer.map(|name| {
                vec![SourceEntry {
                    id: UID.into(),
                    kind: EntryKind::Item,
                    name: name.into(),
                    detail: None,
                    source_ref: None,
                }]
            })
        }

        fn calls(&self) -> usize {
            self.calls.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    fn values() -> ValueCache {
        ValueCache::new(Duration::from_secs(300))
    }

    #[tokio::test(start_paused = true)]
    async fn a_level_is_listed_once_in_its_window() {
        let (listings, values, lister) = (Listings::default(), values(), Lister::new());
        for _ in 0..3 {
            let listed = listings
                .get_or_list("", &values, || lister.list(Ok("GitHub")))
                .await
                .expect("a listing");
            assert_eq!(listed[0].name, "GitHub");
        }
        assert_eq!(lister.calls(), 1);
        // Each level is kept on its own.
        listings
            .get_or_list(UID, &values, || lister.list(Ok("Password")))
            .await
            .expect("a listing");
        assert_eq!(lister.calls(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn a_level_is_listed_again_once_its_window_ends() {
        let (listings, values, lister) = (Listings::default(), values(), Lister::new());
        listings
            .get_or_list("", &values, || lister.list(Ok("GitHub")))
            .await
            .expect("a listing");
        tokio::time::advance(LISTING_TTL).await;
        let listed = listings
            .get_or_list("", &values, || lister.list(Ok("GitHub renamed")))
            .await
            .expect("a listing");
        assert_eq!(listed[0].name, "GitHub renamed");
        assert_eq!(lister.calls(), 2);
    }

    // Keeper refusing the application fails every listing and every read
    // alike, so it rests the session: nothing asks Keeper until the rest
    // ends.
    #[tokio::test(start_paused = true)]
    async fn a_refused_application_rests_the_session() {
        let (listings, values, lister) = (Listings::default(), values(), Lister::new());
        for _ in 0..2 {
            let answer = listings
                .get_or_list("", &values, || lister.list(Err(SourceError::Rejected)))
                .await;
            assert_eq!(answer, Err(SourceError::Rejected));
        }
        assert_eq!(lister.calls(), 1);
        assert_eq!(values.resting(Instant::now()), Some(SourceError::Rejected));
        // Another level rests with it.
        assert_eq!(
            listings
                .get_or_list(UID, &values, || lister.list(Ok("Password")))
                .await,
            Err(SourceError::Rejected)
        );
        assert_eq!(lister.calls(), 1);

        tokio::time::advance(crate::value_cache::ERROR_COOLDOWN).await;
        assert!(listings
            .get_or_list("", &values, || lister.list(Ok("GitHub")))
            .await
            .is_ok());
        assert_eq!(lister.calls(), 2);
    }

    // A record that is gone says nothing about the connection: it is
    // neither kept nor a rest.
    #[tokio::test(start_paused = true)]
    async fn a_failure_is_never_kept() {
        let (listings, values, lister) = (Listings::default(), values(), Lister::new());
        for _ in 0..2 {
            assert_eq!(
                listings
                    .get_or_list(UID, &values, || lister.list(Err(SourceError::NotFound)))
                    .await,
                Err(SourceError::NotFound)
            );
        }
        assert_eq!(lister.calls(), 2);
        assert_eq!(values.resting(Instant::now()), None);
    }

    #[test]
    fn config_round_trip() {
        let json = serde_json::json!({ "encrypted_ksm_config": "iv:tag:ct" });
        let config: KeeperSecurityConfig = serde_json::from_value(json).unwrap();
        assert_eq!(config.encrypted_ksm_config, "iv:tag:ct");
    }
}

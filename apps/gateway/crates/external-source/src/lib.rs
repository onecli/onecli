//! Sources: secret managers a vault is connected to, and the values its
//! keys read from them.
//!
//! A source is one connection from one vault to one provider (an
//! `external_sources` row). A key whose value comes from a source holds one
//! [`SourceRef`] into it, resolved at request time through the key's own
//! vault. Each provider implements [`SourceProvider`] on the same two
//! pieces: a per-vault session map ([`session`]) that re-checks the row on
//! every use, and a value cache inside each session ([`value_cache`]).
//! [`ExternalSourceService`] routes every operation to its provider.
//!
//! Adding a provider is one module here: its [`SourceProvider`], its
//! reference parser with vectors in `source_ref_vectors.json`, and its line
//! in the service's list where the gateway starts.

pub mod bitwarden;
mod bitwarden_api;
mod bitwarden_crypto;
mod listings;
pub mod onepassword;
pub mod onepassword_api;
mod session;
mod single_flight;
mod source_ref;
#[cfg(test)]
mod test_support;
mod value_cache;

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use cache::flush::{FlushHandler, FlushSignal, Signal};
use crypto::Secret;
use dashmap::DashMap;
use serde::Serialize;
use sqlx::PgPool;
use tokio::time::Instant;
use tracing::warn;

pub use source_ref::{InvalidRef, SourceRef};

/// After a destination refuses a source value, how long before the same
/// key's value may be dropped again.
const REFUSAL_WINDOW: Duration = Duration::from_secs(30);
/// The longest value a source may give: a header carries it.
const MAX_VALUE_BYTES: usize = 8192;
/// The most entries one listing answers with, the API's own cap.
const MAX_ENTRIES: usize = 10_000;
/// The longest name or detail an entry is answered with, in characters. A
/// longer one is cut: the API reads none past its own cap, and one odd name
/// must not cost the whole level.
const MAX_SHOWN_CHARS: usize = 256;

// ── Types ───────────────────────────────────────────────────────────────

/// A source connected.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Connected {
    /// The connection's name in the provider, when it has one.
    pub name: Option<String>,
}

/// Why a source is not usable now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Problem {
    NotConnected,
    Unavailable,
    Rejected,
}

/// A source's state, as the provider sees it now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct SourceStatus {
    pub connected: bool,
    pub problem: Option<Problem>,
}

impl SourceStatus {
    pub const CONNECTED: Self = Self {
        connected: true,
        problem: None,
    };

    #[must_use]
    pub fn with_problem(problem: Problem) -> Self {
        Self {
            connected: false,
            problem: Some(problem),
        }
    }
}

/// What an entry of a source is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    Folder,
    Item,
    Field,
}

/// One entry of a source, by name. Never a value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SourceEntry {
    /// Opaque: passed back as `parent` to list what is inside.
    pub id: String,
    pub kind: EntryKind,
    pub name: String,
    pub detail: Option<String>,
    /// The reference a key stores to read this field. Fields only.
    #[serde(rename = "ref")]
    pub source_ref: Option<String>,
}

/// What to list.
#[derive(Debug, Clone, Copy, Default)]
pub struct EntryQuery<'a> {
    /// The id of an entry from an earlier answer: what is inside it. `None`:
    /// the top.
    pub parent: Option<&'a str>,
    /// Only the entries whose name contains this, whatever the case.
    pub search: Option<&'a str>,
}

/// What a check of a reference found. Never the value, its length or any
/// part of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckResult {
    Found,
    NotFound,
    NotHeaderSafe,
    InvalidRef,
    NotConnected,
    Rejected,
    Unavailable,
    RateLimited,
}

/// Every way a source operation fails. Fixed words only: a provider's own
/// error text is logged where it happens and never travels further.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceError {
    /// No provider has that name.
    UnknownProvider,
    /// The connect parameters are not the provider's shape.
    InvalidParams,
    /// The vault has no connection of this provider.
    NotConnected,
    /// The reference or the parent names nothing readable.
    NotFound,
    /// The reference does not follow the provider's grammar.
    InvalidRef,
    /// The value is not one a header may carry.
    NotHeaderSafe,
    /// The provider refused the credential.
    Rejected,
    /// The provider or the internal hop is unreachable.
    Unavailable,
    /// The provider limits the rate.
    RateLimited,
}

impl SourceError {
    /// The fixed words for this failure.
    #[must_use]
    pub fn message(self) -> &'static str {
        match self {
            Self::UnknownProvider => "No such secret manager.",
            Self::InvalidParams => "The connection details are not in the provider's shape.",
            Self::NotConnected => "This secret manager is not connected.",
            Self::NotFound => "Nothing readable has that name.",
            Self::InvalidRef => "The reference is not valid for this secret manager.",
            Self::NotHeaderSafe => "The value cannot be sent in a header.",
            Self::Rejected => "The secret manager refused the connection.",
            Self::Unavailable => "The secret manager cannot be reached right now.",
            Self::RateLimited => "The secret manager is limiting requests. Try again shortly.",
        }
    }
}

impl std::fmt::Display for SourceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for SourceError {}

impl From<InvalidRef> for SourceError {
    fn from(_: InvalidRef) -> Self {
        Self::InvalidRef
    }
}

impl From<Result<Secret, SourceError>> for CheckResult {
    fn from(answer: Result<Secret, SourceError>) -> Self {
        match answer {
            Ok(_) => Self::Found,
            Err(SourceError::NotHeaderSafe) => Self::NotHeaderSafe,
            Err(SourceError::InvalidRef) => Self::InvalidRef,
            Err(SourceError::NotConnected) => Self::NotConnected,
            Err(SourceError::RateLimited) => Self::RateLimited,
            Err(SourceError::NotFound) => Self::NotFound,
            Err(SourceError::Rejected) => Self::Rejected,
            Err(
                SourceError::Unavailable
                | SourceError::UnknownProvider
                | SourceError::InvalidParams,
            ) => Self::Unavailable,
        }
    }
}

/// `value` when a header may carry it: 1 to 8192 bytes, each printable
/// ASCII (0x21 to 0x7E). Anything else could split or forge a header.
pub(crate) fn header_safe(value: Secret) -> Option<Secret> {
    let bytes = value.expose().as_bytes();
    let safe = (1..=MAX_VALUE_BYTES).contains(&bytes.len())
        && bytes.iter().all(|b| (0x21..=0x7e).contains(b));
    safe.then_some(value)
}

/// `text` as an entry is answered with it: whole, or cut to
/// [`MAX_SHOWN_CHARS`] with an ellipsis.
fn shown(text: &str) -> String {
    match text.char_indices().nth(MAX_SHOWN_CHARS - 1) {
        Some((cut, _)) if text[cut..].chars().nth(1).is_some() => format!("{}…", &text[..cut]),
        _ => text.to_string(),
    }
}

/// What a listing answers of the whole `level`: the entries whose name
/// contains `search`, [`MAX_ENTRIES`] at most. The search comes before the
/// cut, so it finds an entry of a level of any size.
fn listed(level: &[SourceEntry], search: Option<&str>) -> Vec<SourceEntry> {
    let word = search.map(str::to_lowercase);
    level
        .iter()
        .filter(|entry| {
            word.as_ref()
                .is_none_or(|word| entry.name.to_lowercase().contains(word))
        })
        .take(MAX_ENTRIES)
        .map(|entry| SourceEntry {
            name: shown(&entry.name),
            detail: entry.detail.as_deref().map(shown),
            ..entry.clone()
        })
        .collect()
}

// ── Trait ───────────────────────────────────────────────────────────────

/// One secret manager. Each vault has at most one connection of it.
#[async_trait]
pub trait SourceProvider: Send + Sync {
    /// The provider's id (`onepassword`, `bitwarden`), as stored in
    /// `external_sources.provider` and `secrets.value_source`.
    fn id(&self) -> &'static str;

    /// Check `raw` against this provider's reference grammar.
    fn parse_ref(&self, raw: &str) -> Result<SourceRef, InvalidRef>;

    /// Connect the vault with provider-specific `params`, writing its row.
    async fn connect(
        &self,
        vault_id: &str,
        params: &serde_json::Value,
    ) -> Result<Connected, SourceError>;

    async fn status(&self, vault_id: &str) -> SourceStatus;

    /// Drop this instance's session of the vault. The row is already gone.
    async fn disconnect(&self, vault_id: &str);

    /// The value `source_ref` names, through the vault's connection.
    async fn resolve(&self, vault_id: &str, source_ref: &SourceRef) -> Result<Secret, SourceError>;

    /// Drop what this instance keeps for `source_ref`, so the next resolve
    /// asks the provider.
    fn forget_value(&self, vault_id: &str, source_ref: &SourceRef);

    /// Every entry under `parent` (an entry's id, or `None` for the top), in
    /// the order a person is shown them. Names only.
    async fn entries(
        &self,
        vault_id: &str,
        parent: Option<&str>,
    ) -> Result<Arc<[SourceEntry]>, SourceError>;
}

// ── Service ─────────────────────────────────────────────────────────────

/// Routes every source operation to its provider by id.
pub struct ExternalSourceService {
    providers: Vec<Arc<dyn SourceProvider>>,
    pool: PgPool,
    /// When each key's value was last dropped after a refusal.
    refused: DashMap<(Box<str>, SourceRef), Instant>,
    /// Tells the other gateway processes which value was refused, so
    /// none sends it again from its own value cache. A single gateway has
    /// none.
    signal: Arc<dyn FlushSignal>,
}

impl ExternalSourceService {
    pub fn new(providers: Vec<Arc<dyn SourceProvider>>, pool: PgPool) -> Self {
        Self {
            providers,
            pool,
            refused: DashMap::new(),
            signal: cache::flush::none(),
        }
    }

    /// The service, telling the other gateway processes through `signal`
    /// which values it drops after a refusal.
    #[must_use]
    pub fn with_signal(mut self, signal: Arc<dyn FlushSignal>) -> Self {
        self.signal = signal;
        self
    }

    /// What this process does with a refusal another process signals. Give
    /// it to the same signal's `subscribe`.
    #[must_use]
    pub fn flush_handler(self: &Arc<Self>) -> Arc<dyn FlushHandler> {
        Arc::new(RefusedElsewhere(Arc::clone(self)))
    }

    /// The provider named `id`.
    ///
    /// # Errors
    ///
    /// [`SourceError::UnknownProvider`] when no provider has that id.
    pub fn provider(&self, id: &str) -> Result<&dyn SourceProvider, SourceError> {
        self.providers
            .iter()
            .find(|p| p.id() == id)
            .map(AsRef::as_ref)
            .ok_or(SourceError::UnknownProvider)
    }

    pub async fn connect(
        &self,
        vault_id: &str,
        provider: &str,
        params: &serde_json::Value,
    ) -> Result<Connected, SourceError> {
        self.provider(provider)?.connect(vault_id, params).await
    }

    pub async fn status(
        &self,
        vault_id: &str,
        provider: &str,
    ) -> Result<SourceStatus, SourceError> {
        Ok(self.provider(provider)?.status(vault_id).await)
    }

    /// Disconnect the vault from `provider`. Answers whether there was a
    /// connection.
    ///
    /// The row goes first: it is what every OTHER gateway instance checks
    /// its session against, so deleting it is the revocation. The local drop
    /// after it only frees this instance's copy sooner.
    pub async fn disconnect(&self, vault_id: &str, provider: &str) -> Result<bool, SourceError> {
        let p = self.provider(provider)?;
        let existed = db::delete_external_source(&self.pool, vault_id, provider)
            .await
            .map_err(|e| {
                warn!(vault_id, provider, error = %e, "source disconnect failed");
                SourceError::Unavailable
            })?;
        p.disconnect(vault_id).await;
        Ok(existed)
    }

    /// The value `raw` names in the vault's `provider` source. Never one a
    /// header could not carry ([`header_safe`]), whatever the provider gives.
    pub async fn resolve(
        &self,
        vault_id: &str,
        provider: &str,
        raw: &str,
    ) -> Result<Secret, SourceError> {
        let p = self.provider(provider)?;
        let source_ref = p.parse_ref(raw)?;
        let value = p.resolve(vault_id, &source_ref).await?;
        header_safe(value).ok_or(SourceError::NotHeaderSafe)
    }

    /// The entries `query` names in the vault's `provider` source, by name.
    pub async fn entries(
        &self,
        vault_id: &str,
        provider: &str,
        query: EntryQuery<'_>,
    ) -> Result<Vec<SourceEntry>, SourceError> {
        let level = self
            .provider(provider)?
            .entries(vault_id, query.parent)
            .await?;
        Ok(listed(&level, query.search))
    }

    /// Whether `raw` resolves, through the same path and cache as a
    /// request. The value is dropped here.
    pub async fn check(
        &self,
        vault_id: &str,
        provider: &str,
        raw: &str,
    ) -> Result<CheckResult, SourceError> {
        self.provider(provider)?;
        Ok(self.resolve(vault_id, provider, raw).await.into())
    }

    /// A destination refused the value `raw` gave: drop it, so the next
    /// request reads the provider again. At most once per key in
    /// [`REFUSAL_WINDOW`], so a destination that refuses every value does
    /// not turn each request into a provider read. Answers whether it
    /// dropped anything, so the caller drops what would replay it too.
    /// A drop is sent to the other gateway processes as well, one message
    /// each time.
    pub async fn refused(&self, vault_id: &str, provider: &str, raw: &str) -> bool {
        let dropped = self.drop_once(vault_id, provider, raw);
        if dropped {
            self.signal
                .publish_source_value(vault_id, provider, raw)
                .await;
        }
        dropped
    }

    /// [`Self::refused`] on this process only.
    fn drop_once(&self, vault_id: &str, provider: &str, raw: &str) -> bool {
        let Ok(p) = self.provider(provider) else {
            return false;
        };
        let Ok(source_ref) = p.parse_ref(raw) else {
            return false;
        };
        let now = self.prune_refused();
        let key = (Box::<str>::from(vault_id), source_ref);
        if self.refused.contains_key(&key) {
            return false;
        }
        p.forget_value(vault_id, &key.1);
        self.refused.insert(key, now);
        true
    }

    /// Another process dropped the value of `raw` after a refusal: drop it
    /// here too, and start the same window, so a refusal seen here soon
    /// after does not read the provider again. Sends nothing.
    fn refused_elsewhere(&self, vault_id: &str, provider: &str, raw: &str) {
        let Ok(p) = self.provider(provider) else {
            return;
        };
        let Ok(source_ref) = p.parse_ref(raw) else {
            return;
        };
        p.forget_value(vault_id, &source_ref);
        let now = self.prune_refused();
        self.refused
            .entry((Box::from(vault_id), source_ref))
            .or_insert(now);
    }

    /// Drop the refusal windows that have ended, before either path adds
    /// one, so the map holds only live windows. Answers the time it used.
    fn prune_refused(&self) -> Instant {
        let now = Instant::now();
        self.refused
            .retain(|_, at| now.duration_since(*at) < REFUSAL_WINDOW);
        now
    }
}

/// Drops a value another process signals as refused.
struct RefusedElsewhere(Arc<ExternalSourceService>);

impl FlushHandler for RefusedElsewhere {
    fn on_message(&self, payload: &str) {
        // The workspace message and a refused one are the plain cache's
        // handler's to read and log (`proxy::connect::flush_signal`).
        if let Ok(Signal::SourceValue(message)) = Signal::decode(payload) {
            self.0
                .refused_elsewhere(&message.vault, &message.provider, &message.source_ref);
        }
    }

    // A message missed while the subscription was down leaves that value
    // until its own TTL, as before there was a signal.
    fn on_reconnect(&self) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_header_carries_printable_ascii_only() {
        for good in [
            "a",
            "sk-proj-AbC_123",
            "~!@#$%^&*()",
            &"x".repeat(MAX_VALUE_BYTES),
        ] {
            assert!(header_safe(Secret::new(good)).is_some(), "{good}");
        }
        for bad in [
            "",
            "with space",
            "line\nbreak",
            "cr\r",
            "tab\t",
            "nul\0",
            "del\u{7f}",
            "caf\u{e9}",
            &"x".repeat(MAX_VALUE_BYTES + 1),
        ] {
            assert!(header_safe(Secret::new(bad)).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn a_check_never_reads_as_found_unless_a_value_came_back() {
        assert_eq!(CheckResult::from(Ok(Secret::new("v"))), CheckResult::Found);
        for (error, result) in [
            (SourceError::NotFound, CheckResult::NotFound),
            (SourceError::NotHeaderSafe, CheckResult::NotHeaderSafe),
            (SourceError::InvalidRef, CheckResult::InvalidRef),
            (SourceError::NotConnected, CheckResult::NotConnected),
            (SourceError::Unavailable, CheckResult::Unavailable),
            (SourceError::Rejected, CheckResult::Rejected),
            (SourceError::RateLimited, CheckResult::RateLimited),
        ] {
            assert_eq!(CheckResult::from(Err(error)), result, "{error:?}");
        }
    }

    #[test]
    fn entries_and_statuses_serialize_in_the_door_shape() {
        let entry = SourceEntry {
            id: "v/i".into(),
            kind: EntryKind::Field,
            name: "credential".into(),
            detail: None,
            source_ref: Some("op://v/i/f".into()),
        };
        assert_eq!(
            serde_json::to_value(&entry).unwrap(),
            serde_json::json!({"id":"v/i","kind":"field","name":"credential","detail":null,"ref":"op://v/i/f"})
        );
        assert_eq!(
            serde_json::to_value(SourceStatus::with_problem(Problem::Rejected)).unwrap(),
            serde_json::json!({"connected":false,"problem":"rejected"})
        );
    }

    fn folder(name: &str) -> SourceEntry {
        SourceEntry {
            id: name.into(),
            kind: EntryKind::Folder,
            name: name.into(),
            detail: None,
            source_ref: None,
        }
    }

    #[test]
    fn a_search_finds_an_entry_past_the_cap() {
        let level: Vec<_> = (0..=MAX_ENTRIES)
            .map(|n| folder(&format!("Key {n:05}")))
            .collect();
        assert_eq!(listed(&level, None).len(), MAX_ENTRIES);
        assert_eq!(listed(&level, Some("KEY 10000")), level[MAX_ENTRIES..]);
        assert_eq!(listed(&level, Some("nothing")), []);
    }

    #[test]
    fn a_long_name_or_detail_is_cut_and_still_found_whole() {
        assert_eq!(shown("Production"), "Production");
        assert_eq!(shown(""), "");
        let exact = "é".repeat(MAX_SHOWN_CHARS);
        assert_eq!(shown(&exact), exact);
        let cut = shown(&"é".repeat(MAX_SHOWN_CHARS + 1));
        assert_eq!(cut.chars().count(), MAX_SHOWN_CHARS);
        assert!(cut.ends_with('…'));
        // Two UTF-16 units each: still inside what the API reads (512).
        assert!(shown(&"😀".repeat(400)).encode_utf16().count() <= 512);

        let long = SourceEntry {
            detail: Some("d".repeat(600)),
            ..folder(&format!("{}end", "n".repeat(600)))
        };
        let found = listed(&[long], Some("END"));
        assert_eq!(found.len(), 1);
        for text in [Some(&found[0].name), found[0].detail.as_ref()] {
            assert_eq!(text.map(|t| t.chars().count()), Some(MAX_SHOWN_CHARS));
        }
    }

    /// A provider that resolves every reference and counts what it forgot.
    struct Counting {
        forgot: std::sync::atomic::AtomicUsize,
    }

    #[async_trait]
    impl SourceProvider for Counting {
        fn id(&self) -> &'static str {
            onepassword::PROVIDER
        }
        fn parse_ref(&self, raw: &str) -> Result<SourceRef, InvalidRef> {
            onepassword::parse_ref(raw)
        }
        async fn connect(&self, _: &str, _: &serde_json::Value) -> Result<Connected, SourceError> {
            Err(SourceError::Rejected)
        }
        async fn status(&self, _: &str) -> SourceStatus {
            SourceStatus::CONNECTED
        }
        async fn disconnect(&self, _: &str) {}
        async fn resolve(&self, _: &str, _: &SourceRef) -> Result<Secret, SourceError> {
            Ok(Secret::new("value"))
        }
        fn forget_value(&self, _: &str, _: &SourceRef) {
            self.forgot
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        async fn entries(
            &self,
            _: &str,
            _: Option<&str>,
        ) -> Result<Arc<[SourceEntry]>, SourceError> {
            Ok(Arc::default())
        }
    }

    fn service_with(provider: Arc<Counting>) -> ExternalSourceService {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://unused@127.0.0.1:1/unused")
            .expect("a lazy pool");
        ExternalSourceService::new(vec![provider], pool)
    }

    #[tokio::test(start_paused = true)]
    async fn a_refused_value_is_dropped_at_most_once_per_window() {
        let provider = Arc::new(Counting {
            forgot: std::sync::atomic::AtomicUsize::new(0),
        });
        let service = service_with(Arc::clone(&provider));
        let forgot = || provider.forgot.load(std::sync::atomic::Ordering::SeqCst);

        assert!(service.refused("v1", "onepassword", "op://v/i/f").await);
        assert!(!service.refused("v1", "onepassword", "op://v/i/f").await);
        assert_eq!(forgot(), 1);
        // Another key, or the same reference in another vault, is its own.
        assert!(service.refused("v1", "onepassword", "op://v/i/g").await);
        assert!(service.refused("v2", "onepassword", "op://v/i/f").await);
        assert_eq!(forgot(), 3);

        tokio::time::advance(REFUSAL_WINDOW).await;
        assert!(service.refused("v1", "onepassword", "op://v/i/f").await);
        assert_eq!(forgot(), 4);

        // Nothing to drop for a provider or reference that does not parse.
        assert!(
            !service
                .refused(
                    "v1",
                    "bitwarden",
                    "bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c"
                )
                .await
        );
        assert!(!service.refused("v1", "onepassword", "op://bad").await);
    }

    /// Two gateway processes on one signal: a refusal on one drops the
    /// value on both, with one message, and the other's own refusal of it
    /// soon after neither reads nor sends again.
    #[tokio::test(start_paused = true)]
    async fn a_refusal_on_one_process_drops_the_value_on_every_process() {
        let bus = Arc::new(cache::flush::InProcessBus::new());
        let process = || {
            let provider = Arc::new(Counting {
                forgot: std::sync::atomic::AtomicUsize::new(0),
            });
            let signal: Arc<dyn FlushSignal> = bus.clone();
            let service = Arc::new(service_with(Arc::clone(&provider)).with_signal(signal));
            bus.subscribe(service.flush_handler());
            (provider, service)
        };
        let (a_provider, a) = process();
        let (b_provider, b) = process();
        let forgot = |p: &Counting| p.forgot.load(std::sync::atomic::Ordering::SeqCst);

        assert!(a.refused("v1", "onepassword", "op://v/i/f").await);
        assert_eq!(forgot(&b_provider), 1, "the other process dropped it");
        // The publisher receives its own message, and dropping again is
        // harmless.
        assert_eq!(forgot(&a_provider), 2);

        // Within the window the other process neither drops nor sends.
        assert!(!b.refused("v1", "onepassword", "op://v/i/f").await);
        assert_eq!(forgot(&a_provider), 2);
        assert_eq!(forgot(&b_provider), 1);

        // A workspace message, or a reference that does not parse, drops
        // nothing.
        bus.publish("o1", "v1").await;
        bus.deliver(r#"{"v":1,"vault":"v1","provider":"onepassword","ref":"op://bad"}"#);
        assert_eq!(forgot(&b_provider), 1);
    }

    /// Notices from other processes alone never grow the map past the live
    /// windows: one that arrives after the window drops the ended ones.
    #[tokio::test(start_paused = true)]
    async fn notices_from_elsewhere_keep_only_live_windows() {
        let service = service_with(Arc::new(Counting {
            forgot: std::sync::atomic::AtomicUsize::new(0),
        }));
        for i in 0..20 {
            service.refused_elsewhere("v1", "onepassword", &format!("op://v/i{i}/f"));
        }
        assert_eq!(service.refused.len(), 20);

        tokio::time::advance(REFUSAL_WINDOW).await;
        service.refused_elsewhere("v1", "onepassword", "op://v/last/f");
        assert_eq!(service.refused.len(), 1, "only the live window is kept");
    }

    /// A signal that counts what is sent on it.
    #[derive(Default)]
    struct Sent(std::sync::Mutex<Vec<(String, String, String)>>);

    #[async_trait]
    impl FlushSignal for Sent {
        async fn publish(&self, _: &str, _: &str) {}
        async fn publish_source_value(&self, vault: &str, provider: &str, source_ref: &str) {
            self.0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push((vault.into(), provider.into(), source_ref.into()));
        }
        fn subscribe(&self, _: Arc<dyn FlushHandler>) {}
    }

    #[tokio::test(start_paused = true)]
    async fn only_a_refusal_that_dropped_is_sent() {
        let sent = Arc::new(Sent::default());
        let signal: Arc<dyn FlushSignal> = sent.clone();
        let service = service_with(Arc::new(Counting {
            forgot: std::sync::atomic::AtomicUsize::new(0),
        }))
        .with_signal(signal);
        for _ in 0..5 {
            service.refused("v1", "onepassword", "op://v/i/f").await;
        }
        service.refused("v1", "onepassword", "op://bad").await;
        assert_eq!(
            *sent.0.lock().expect("sent"),
            [("v1".into(), "onepassword".into(), "op://v/i/f".into())]
        );
    }

    #[tokio::test]
    async fn an_unknown_provider_is_refused_everywhere() {
        let service = service_with(Arc::new(Counting {
            forgot: std::sync::atomic::AtomicUsize::new(0),
        }));
        assert_eq!(
            service.resolve("v1", "nope", "op://v/i/f").await.err(),
            Some(SourceError::UnknownProvider)
        );
        assert_eq!(
            service.check("v1", "nope", "op://v/i/f").await,
            Err(SourceError::UnknownProvider)
        );
        assert_eq!(
            service.check("v1", "onepassword", "op://v/i").await,
            Ok(CheckResult::InvalidRef)
        );
    }
}

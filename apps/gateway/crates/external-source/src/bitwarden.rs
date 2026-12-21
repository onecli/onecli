//! Bitwarden as a source, through the Agent Access relay.
//!
//! The connection is this gateway's identity keypair and the Noise transport
//! state it agreed with the person's listener (`aac listen --psk`), sealed in
//! the vault's `external_sources` row ([`crate::bitwarden_db`]). A key with
//! `value_source = "bitwarden"` holds `bw://<item-id>/<field>` and resolves by
//! asking the listener for that item by id. The protocol cannot list items,
//! so entries are found by website: one domain query whose answer keeps the
//! item id, username and address, never the password.
//!
//! The relay client is opened lazily on first use, from the cached
//! transport, and held in the vault's session ([`crate::session`]).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use ap_client::{
    ClientError, CredentialData, CredentialQuery, DefaultProxyClient, IdentityFingerprint,
    ProxyClient, PskToken, RemoteClient, RemoteClientHandle, RemoteClientNotification,
};
use async_trait::async_trait;
use cache::CacheStore;
use crypto::{CryptoService, Secret};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use tokio::sync::{mpsc, Mutex, MutexGuard};
use tokio::time::Instant;
use tracing::{info, warn};

use crate::bitwarden_db::{
    decrypt_connection_data, encrypt_connection_data, BitwardenConnectionStore,
    BitwardenIdentityProvider, ExternalSourceOwner, Persist, SessionLink, SharedGeneration,
    SharedPersist,
};
use crate::session::{Live, SessionState, Sessions};
use crate::source_ref::{is_dot_segment, segments_after};
use crate::{
    Connected, EntryKind, EntryQuery, InvalidRef, Problem, SourceEntry, SourceError,
    SourceProvider, SourceRef, SourceStatus,
};

pub const PROVIDER: &str = "bitwarden";
/// The longest item id.
const MAX_ITEM_ID: usize = 128;
/// The longest website a search takes.
const MAX_SEARCH: usize = 253;
/// How long one question to the listener may take.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// How long a question the listener left unanswered marks it offline,
/// unless it answers sooner.
const UNANSWERED_TTL_SECS: u64 = 15 * 60;

/// The mark that the listener of one pairing left its last question
/// unanswered. A pairing is named by the identity the gateway made for it,
/// a new one each time, so a question of an earlier pairing that times out
/// late never marks the current one. Ids only: the vault's, and the
/// fingerprint of a public key.
fn unanswered_key(vault_id: &str, pairing: &IdentityFingerprint) -> String {
    format!(
        "source:bitwarden:unanswered:{vault_id}:{}",
        pairing.to_hex()
    )
}

/// Whether the listener answered: with the item, or with a refusal (no
/// such item, or the person said no). Anything else means no answer came.
fn listener_answered<T>(answer: &Result<T, ClientError>) -> bool {
    matches!(answer, Ok(_) | Err(ClientError::CredentialRequestFailed(_)))
}

/// The fields a reference may name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Field {
    Password,
    Username,
}

impl Field {
    fn parse(name: &str) -> Option<Self> {
        match name {
            "password" => Some(Self::Password),
            "username" => Some(Self::Username),
            _ => None,
        }
    }
}

/// `raw` when it is `bw://<item-id>/<field>`: an item id of 1 to 128
/// characters from `[A-Za-z0-9._-]`, not `.` or `..`, and the field
/// `password` or `username`.
pub fn parse_ref(raw: &str) -> Result<SourceRef, InvalidRef> {
    let mut segments = segments_after(raw, "bw").ok_or(InvalidRef)?;
    let (Some(item), Some(field), None) = (segments.next(), segments.next(), segments.next())
    else {
        return Err(InvalidRef);
    };
    if !item_id_ok(item) || Field::parse(field).is_none() {
        return Err(InvalidRef);
    }
    Ok(SourceRef::checked(raw))
}

fn item_id_ok(id: &str) -> bool {
    (1..=MAX_ITEM_ID).contains(&id.len())
        && !is_dot_segment(id)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// The item id and field of a parsed reference.
fn ref_parts(source_ref: &SourceRef) -> Option<(&str, Field)> {
    let mut segments = source_ref.segments();
    Some((segments.next()?, Field::parse(segments.next()?)?))
}

/// Parse a hex-encoded fingerprint string into an `IdentityFingerprint`.
pub(crate) fn parse_fingerprint(hex_str: &str) -> Option<IdentityFingerprint> {
    let bytes = hex::decode(hex_str).ok()?;
    let arr: [u8; 32] = bytes.try_into().ok()?;
    Some(IdentityFingerprint(arr))
}

// ── Connection data ─────────────────────────────────────────────────────

/// Bitwarden-specific data stored in `external_sources.connection_data`.
/// Each field is optional: pairing builds it up step by step.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BitwardenConnectionData {
    /// Hex-encoded fingerprint of the remote (listener) device.
    pub fingerprint: Option<String>,
    /// COSE-encoded identity keypair bytes.
    #[serde(
        serialize_with = "serialize_bytes_opt",
        deserialize_with = "deserialize_bytes_opt",
        default
    )]
    pub key_data: Option<Vec<u8>>,
    /// Noise protocol transport state (CBOR bytes).
    #[serde(
        serialize_with = "serialize_bytes_opt",
        deserialize_with = "deserialize_bytes_opt",
        default
    )]
    pub transport_state: Option<Vec<u8>>,
}

/// Serialize `Option<Vec<u8>>` as base64 string for JSON storage.
fn serialize_bytes_opt<S: serde::Serializer>(
    val: &Option<Vec<u8>>,
    s: S,
) -> Result<S::Ok, S::Error> {
    use base64::Engine;
    match val {
        Some(bytes) => s.serialize_some(&base64::engine::general_purpose::STANDARD.encode(bytes)),
        None => s.serialize_none(),
    }
}

/// Deserialize `Option<Vec<u8>>` from base64 string.
fn deserialize_bytes_opt<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Vec<u8>>, D::Error> {
    use base64::Engine;
    Option::<String>::deserialize(d)?
        .map(|s| {
            base64::engine::general_purpose::STANDARD
                .decode(&s)
                .map_err(serde::de::Error::custom)
        })
        .transpose()
}

/// The connect parameters.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConnectParams {
    /// The listener's `<64 hex psk>_<64 hex fingerprint>` token.
    pairing_code: Secret,
}

// ── Session ─────────────────────────────────────────────────────────────

struct BwSession {
    /// The relay client, opened on first use. Held across a request, so one
    /// question at a time goes to the listener.
    client: Mutex<Option<Link>>,
    identity: BitwardenIdentityProvider,
    /// Shared with the session's connection store, whose write-throughs
    /// advance it ([`SharedGeneration`]).
    generation: SharedGeneration,
    connection_data: Option<BitwardenConnectionData>,
    owner: ExternalSourceOwner,
    /// Where the store's write-throughs go ([`Persist`]).
    persist: SharedPersist,
}

/// An open relay client. It takes questions from the moment its pairing or
/// restore returns: ap-client answers either only once the transport is in
/// place. The relay may drop it later, and a dropped client takes no more
/// questions, so the session opens a new one in its place.
struct Link {
    client: RemoteClient,
    /// Set when the client's relay connection ends ([`watch_link`]).
    dropped: Arc<AtomicBool>,
}

impl Link {
    fn is_dropped(&self) -> bool {
        self.dropped.load(Ordering::Relaxed)
    }
}

impl SessionState for BwSession {
    fn generation(&self) -> Option<db::ExternalSourceGeneration> {
        self.generation.lock().ok().and_then(|g| *g)
    }

    async fn close(&self) {
        // Waits for an in-flight request; dropping the handle disconnects.
        self.client.lock().await.take();
    }
}

impl BwSession {
    fn new(
        identity: BitwardenIdentityProvider,
        generation: Option<db::ExternalSourceGeneration>,
        connection_data: Option<BitwardenConnectionData>,
        owner: ExternalSourceOwner,
        persist: Persist,
    ) -> Self {
        Self {
            client: Mutex::new(None),
            identity,
            generation: Arc::new(std::sync::Mutex::new(generation)),
            connection_data,
            owner,
            persist: Arc::new(tokio::sync::Mutex::new(persist)),
        }
    }

    /// What this session's connection store shares with it.
    fn link(&self) -> SessionLink {
        SessionLink {
            generation: Arc::clone(&self.generation),
            persist: Arc::clone(&self.persist),
        }
    }

    fn remote_fingerprint(&self) -> Option<IdentityFingerprint> {
        self.connection_data
            .as_ref()
            .and_then(|cd| cd.fingerprint.as_deref())
            .and_then(parse_fingerprint)
    }
}

// ── Provider ────────────────────────────────────────────────────────────

pub struct BitwardenConfig {
    pub proxy_url: String,
}

/// Opens a client's connection to the relay.
type Relay = Arc<dyn Fn() -> Box<dyn ProxyClient> + Send + Sync>;

pub struct BitwardenSourceProvider {
    /// The configured relay (`BitwardenConfig::proxy_url`).
    relay: Relay,
    pool: PgPool,
    crypto: Arc<CryptoService>,
    sessions: Sessions<BwSession>,
    /// Remembers a listener that left a question unanswered, so every
    /// gateway instance reports it offline. The relay has no ping, and a
    /// probe question could prompt the person, so nothing else asks.
    health: Arc<dyn CacheStore>,
    /// How long one question waits for its answer ([`REQUEST_TIMEOUT`]).
    request_timeout: Duration,
}

impl BitwardenSourceProvider {
    pub fn new(config: BitwardenConfig, pool: PgPool, crypto: Arc<CryptoService>) -> Self {
        let sessions = Sessions::new(PROVIDER, pool.clone(), crate::value_cache::ttl_from_env());
        let BitwardenConfig { proxy_url } = config;
        let relay: Relay =
            Arc::new(move || Box::new(DefaultProxyClient::from_url(proxy_url.clone())));
        Self {
            relay,
            pool,
            crypto,
            sessions,
            health: cache::in_memory(),
            request_timeout: REQUEST_TIMEOUT,
        }
    }

    /// Keep the listener's health in `store`, shared by every instance
    /// (Redis when a shared store is set). The default is in memory.
    #[must_use]
    pub fn with_store(mut self, store: Arc<dyn CacheStore>) -> Self {
        self.health = store;
        self
    }

    /// Record whether the listener of `pairing` answered. A store that
    /// fails changes nothing: the mark only shapes the status.
    async fn record_answer(&self, vault_id: &str, pairing: &IdentityFingerprint, answered: bool) {
        let key = unanswered_key(vault_id, pairing);
        if answered {
            self.health.del(&key).await;
        } else {
            self.health.set_raw(&key, "1", UNANSWERED_TTL_SECS).await;
        }
    }

    async fn left_unanswered(&self, vault_id: &str, pairing: &IdentityFingerprint) -> bool {
        self.health
            .get_raw(&unanswered_key(vault_id, pairing))
            .await
            .is_some()
    }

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

    /// Read the row and open its identity. A row with no identity (a pairing
    /// that never finished) is no connection.
    async fn load(&self, vault_id: &str) -> Result<Option<BwSession>, SourceError> {
        let row = db::find_external_source(&self.pool, vault_id, PROVIDER)
            .await
            .map_err(|e| {
                warn!(vault_id, error = %e, "bitwarden: could not read the connection");
                SourceError::Unavailable
            })?;
        let Some(row) = row else { return Ok(None) };
        let owner = ExternalSourceOwner {
            org_id: row.organization_id.clone(),
            row_id: row.id.clone(),
        };
        let Some(data) = row.connection_data.as_ref() else {
            return Ok(None);
        };
        let cd = decrypt_connection_data(&self.crypto, data, &owner)
            .await
            .map_err(|e| {
                warn!(vault_id, error = ?e, "bitwarden: the connection could not be opened");
                SourceError::Unavailable
            })?;
        let Some(key_data) = cd.key_data.as_deref() else {
            return Ok(None);
        };
        let identity = BitwardenIdentityProvider::from_cose(key_data).map_err(|e| {
            warn!(vault_id, error = %e, "bitwarden: the identity could not be read");
            SourceError::Unavailable
        })?;
        Ok(Some(BwSession::new(
            identity,
            Some(row.generation),
            Some(cd),
            owner,
            Persist::Row,
        )))
    }

    /// Open a relay client for `session`, its write-throughs going to the
    /// vault's row.
    async fn open_client(&self, vault_id: &str, session: &BwSession) -> Result<Link, ClientError> {
        let store = BitwardenConnectionStore::new(
            self.pool.clone(),
            vault_id.to_string(),
            Some(session.identity.to_cose()),
            Arc::clone(&self.crypto),
            session.connection_data.as_ref(),
            session.owner.clone(),
            session.link(),
        );
        let RemoteClientHandle {
            client,
            notifications,
            requests: _,
        } = RemoteClient::connect(
            Box::new(session.identity.clone_provider()),
            Box::new(store),
            (self.relay)(),
        )
        .await?;
        let dropped = Arc::new(AtomicBool::new(false));
        watch_link(vault_id.to_string(), notifications, Arc::clone(&dropped));
        Ok(Link { client, dropped })
    }

    /// The session's client: the one it holds, or one restored from the
    /// cached transport when it holds none or the relay dropped it. A
    /// failure to restore rests the session ([`crate::value_cache`]).
    async fn client<'a>(
        &self,
        vault_id: &str,
        live: &'a Live<BwSession>,
    ) -> Result<MutexGuard<'a, Option<Link>>, SourceError> {
        if let Some(error) = live.values.resting(Instant::now()) {
            return Err(error);
        }
        let mut guard = live.state.client.lock().await;
        if guard.as_ref().is_some_and(Link::is_dropped) {
            info!(
                vault_id,
                "bitwarden: the relay dropped the client; opening another"
            );
            *guard = None;
        }
        if guard.is_none() {
            let fingerprint = live
                .state
                .remote_fingerprint()
                .ok_or(SourceError::NotConnected)?;
            let restored = async {
                let link = self.open_client(vault_id, &live.state).await?;
                link.client.load_cached_connection(fingerprint).await?;
                Ok::<_, ClientError>(link)
            }
            .await;
            match restored {
                Ok(link) => {
                    info!(vault_id, "bitwarden: session restored");
                    *guard = Some(link);
                }
                Err(e) => {
                    warn!(vault_id, error = %e, "bitwarden: session restore failed");
                    live.values.rest(SourceError::Unavailable, Instant::now());
                    return Err(SourceError::Unavailable);
                }
            }
        }
        Ok(guard)
    }

    /// Write a proven pairing to the vault's row: the latest data its
    /// store held, else the data it started with. From here its
    /// write-throughs go to the row, at the generation written here.
    /// Returns what it wrote: a client the session opens again starts there.
    async fn commit(
        &self,
        vault_id: &str,
        session: &BwSession,
    ) -> Result<BitwardenConnectionData, SourceError> {
        let unavailable = |e: anyhow::Error| {
            warn!(vault_id, error = %e, "bitwarden: could not store the connection");
            SourceError::Unavailable
        };
        let mut persist = session.persist.lock().await;
        let held = match &mut *persist {
            Persist::Held(held) => held.take(),
            Persist::Row => None,
        };
        let data = held
            .or_else(|| session.connection_data.clone())
            .ok_or(SourceError::Unavailable)?;
        let sealed = encrypt_connection_data(&self.crypto, &data, &session.owner)
            .await
            .map_err(unavailable)?;
        let generation = db::upsert_external_source(
            &self.pool,
            &session.owner.row_id,
            vault_id,
            PROVIDER,
            "paired",
            Some(&sealed),
        )
        .await
        .map_err(unavailable)?;
        if let Ok(mut current) = session.generation.lock() {
            *current = Some(generation);
        }
        *persist = Persist::Row;
        Ok(data)
    }

    /// Ask the listener one question.
    async fn ask(
        &self,
        vault_id: &str,
        live: &Live<BwSession>,
        query: &CredentialQuery,
    ) -> Result<CredentialData, SourceError> {
        let mut guard = self.client(vault_id, live).await?;
        let link = guard.as_ref().ok_or(SourceError::Unavailable)?;
        let answer = link
            .client
            .request_credential(query, Some(self.request_timeout))
            .await;
        if let Err(e) = &answer {
            warn!(vault_id, error = %e, "bitwarden: request failed");
            if matches!(e, ClientError::ChannelClosed) {
                // The client stopped (the relay dropped it before its notice
                // was read): the next question opens another.
                *guard = None;
            }
        }
        drop(guard);
        let pairing = live.state.identity.fingerprint();
        self.record_answer(vault_id, &pairing, listener_answered(&answer))
            .await;
        answer.map_err(|e| request_error(&e))
    }
}

/// What a failed question means: the listener or relay is out of reach, or
/// the item cannot be read.
fn request_error(error: &ClientError) -> SourceError {
    match error {
        ClientError::CredentialRequestFailed(_) => SourceError::NotFound,
        _ => SourceError::Unavailable,
    }
}

/// What a failed pairing means: the relay is out of reach, or the code was
/// refused. No handshake in time is a refusal of the code entered (wrong,
/// used or expired, or no listener holds it), not an outage.
fn pairing_error(error: &ClientError) -> SourceError {
    match error {
        ClientError::ConnectionFailed(_)
        | ClientError::WebSocket(_)
        | ClientError::ProxyAuthFailed(_)
        | ClientError::ChannelClosed => SourceError::Unavailable,
        _ => SourceError::Rejected,
    }
}

/// The value of `field` in `credential`, from the item `item_id` only.
fn field_value(credential: CredentialData, item_id: &str, field: Field) -> Option<Secret> {
    if credential
        .credential_id
        .as_deref()
        .is_some_and(|id| id != item_id)
    {
        return None;
    }
    match field {
        Field::Password => credential.password.map(|p| Secret::new(p.as_str())),
        Field::Username => credential.username.map(Secret::new),
    }
}

/// The website to look for in what was typed: the host part of a URL
/// (`https://github.com/login` looks for `github.com`). The listener
/// matches the term as text, so a scheme or a path would match nothing.
fn website_term(search: &str) -> &str {
    let typed = search.trim();
    let rest = typed.split_once("://").map_or(typed, |(_, after)| after);
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    &rest[..end]
}

/// The two field entries for a found login, or none without an item id.
/// The password has been dropped by the caller.
fn found_entries(credential: &CredentialData, search: &str) -> Vec<SourceEntry> {
    let Some(item_id) = credential
        .credential_id
        .as_deref()
        .filter(|id| item_id_ok(id))
    else {
        return Vec::new();
    };
    let host = credential
        .uri
        .as_deref()
        .and_then(|uri| reqwest::Url::parse(uri).ok())
        .and_then(|url| url.host_str().map(str::to_string))
        .unwrap_or_else(|| search.to_string());
    let detail = match credential.username.as_deref() {
        Some(username) => format!("{username} \u{b7} {host}"),
        None => host,
    };
    [("password", "Password"), ("username", "Username")]
        .into_iter()
        .map(|(field, name)| SourceEntry {
            id: field.to_string(),
            kind: EntryKind::Field,
            name: name.to_string(),
            detail: Some(detail.clone()),
            source_ref: Some(format!("bw://{item_id}/{field}")),
        })
        .collect()
}

/// Logs the client's notifications and marks the link dropped when its
/// relay connection ends: on the notice, or when the notices stop (the
/// client's loop has ended, also when a notice was lost to a full channel).
/// Ends when the client is dropped.
fn watch_link(
    vault_id: String,
    mut notifications: mpsc::Receiver<RemoteClientNotification>,
    dropped: Arc<AtomicBool>,
) {
    tokio::spawn(async move {
        while let Some(notification) = notifications.recv().await {
            match notification {
                RemoteClientNotification::Ready {
                    can_request_credentials,
                } => {
                    info!(vault_id = %vault_id, can_request_credentials, "bitwarden: ready");
                }
                // What the item holds stays out of the log.
                RemoteClientNotification::CredentialReceived { .. } => {
                    info!(vault_id = %vault_id, "bitwarden: credential received");
                }
                // So does a pairing code.
                RemoteClientNotification::RendezvousResolving { .. } => {
                    info!(vault_id = %vault_id, "bitwarden: resolving a pairing code");
                }
                RemoteClientNotification::Error { message, context } => {
                    warn!(vault_id = %vault_id, error = %message, context = ?context, "bitwarden: error");
                }
                RemoteClientNotification::Disconnected { reason } => {
                    dropped.store(true, Ordering::Relaxed);
                    warn!(vault_id = %vault_id, reason = ?reason, "bitwarden: disconnected");
                }
                other => info!(vault_id = %vault_id, notification = ?other, "bitwarden"),
            }
        }
        dropped.store(true, Ordering::Relaxed);
    });
}

#[async_trait]
impl SourceProvider for BitwardenSourceProvider {
    fn id(&self) -> &'static str {
        PROVIDER
    }

    fn parse_ref(&self, raw: &str) -> Result<SourceRef, InvalidRef> {
        parse_ref(raw)
    }

    /// Pair from the listener's code with a fresh identity. Nothing about
    /// the vault's current connection changes until the pairing is proven:
    /// the new session pairs uninstalled, its write-throughs held in memory.
    /// Only then is the row written and the session installed, replacing the
    /// old one. A failed pairing writes nothing and leaves the old in place.
    async fn connect(
        &self,
        vault_id: &str,
        params: &serde_json::Value,
    ) -> Result<Connected, SourceError> {
        let params = ConnectParams::deserialize(params).map_err(|_| SourceError::InvalidParams)?;
        let (psk, fingerprint) = PskToken::parse(params.pairing_code.expose())
            .map_err(|_| SourceError::Rejected)?
            .into_parts();

        let (org_id, row_id) = db::find_external_source_owner(&self.pool, vault_id, PROVIDER)
            .await
            .map_err(|e| {
                warn!(vault_id, error = %e, "bitwarden: could not read the vault");
                SourceError::Unavailable
            })?
            .ok_or(SourceError::NotFound)?;
        let identity = BitwardenIdentityProvider::generate();
        let initial = BitwardenConnectionData {
            fingerprint: Some(fingerprint.to_hex()),
            key_data: Some(identity.to_cose()),
            transport_state: None,
        };
        let mut session = BwSession::new(
            identity,
            None,
            Some(initial),
            ExternalSourceOwner { org_id, row_id },
            Persist::Held(None),
        );
        let paired = async {
            let link = self.open_client(vault_id, &session).await?;
            link.client.pair_with_psk(psk, fingerprint).await?;
            Ok::<_, ClientError>(link)
        }
        .await;
        let link = paired.map_err(|e| {
            warn!(vault_id, error = %e, "bitwarden: pairing failed");
            pairing_error(&e)
        })?;
        // What was written carries the transport: a client opened again
        // after the relay drops this one restores from it.
        session.connection_data = Some(self.commit(vault_id, &session).await?);
        *session.client.lock().await = Some(link);
        self.sessions.install(vault_id, session);
        info!(vault_id, "bitwarden: paired");
        Ok(Connected { name: None })
    }

    async fn status(&self, vault_id: &str) -> SourceStatus {
        let live = match self.session(vault_id).await {
            Ok(Some(live)) => live,
            Ok(None) => return SourceStatus::with_problem(Problem::NotConnected),
            Err(_) => return SourceStatus::with_problem(Problem::Unavailable),
        };
        // An open client says the relay is reached. Whether the listener is
        // up shows only when it is asked something, so its last answer
        // decides: a question this pairing left unanswered reads as offline.
        let pairing = live.state.identity.fingerprint();
        match self.client(vault_id, &live).await.map(drop) {
            Ok(()) if self.left_unanswered(vault_id, &pairing).await => {
                SourceStatus::with_problem(Problem::ListenerOffline)
            }
            Ok(()) => SourceStatus::CONNECTED,
            Err(SourceError::NotConnected) => SourceStatus::with_problem(Problem::NotConnected),
            Err(_) => SourceStatus::with_problem(Problem::ListenerOffline),
        }
    }

    async fn disconnect(&self, vault_id: &str) {
        self.sessions.remove(vault_id);
        info!(vault_id, "bitwarden: disconnected");
    }

    async fn resolve(&self, vault_id: &str, source_ref: &SourceRef) -> Result<Secret, SourceError> {
        let (item_id, field) = ref_parts(source_ref).ok_or(SourceError::InvalidRef)?;
        let live = self.connected(vault_id).await?;
        self.sessions
            .read(vault_id, &live, source_ref, || async {
                let credential = self
                    .ask(vault_id, &live, &CredentialQuery::Id(item_id.to_string()))
                    .await?;
                field_value(credential, item_id, field).ok_or(SourceError::NotFound)
            })
            .await
    }

    fn forget_value(&self, vault_id: &str, source_ref: &SourceRef) {
        if let Some(live) = self.sessions.peek(vault_id) {
            live.values.forget(source_ref);
        }
    }

    /// Find a login by website: asks the listener once, and answers its
    /// password and username fields, by name only. The listener answers one
    /// login: a website that matches several reads as none, and the item
    /// id is the way to name one of them.
    async fn entries(
        &self,
        vault_id: &str,
        query: EntryQuery<'_>,
    ) -> Result<Vec<SourceEntry>, SourceError> {
        let search = match query {
            EntryQuery {
                parent: None,
                search: Some(search),
            } if (1..=MAX_SEARCH).contains(&search.len()) => search,
            _ => return Err(SourceError::NotSupported),
        };
        let term = website_term(search);
        if term.is_empty() {
            return Ok(Vec::new());
        }
        let live = self.connected(vault_id).await?;
        let mut credential = match self
            .ask(vault_id, &live, &CredentialQuery::Domain(term.to_string()))
            .await
        {
            Ok(credential) => credential,
            Err(SourceError::NotFound) => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        // Dropped (and wiped) before anything else reads the answer.
        drop(credential.password.take());
        drop(credential.totp.take());
        drop(credential.notes.take());
        Ok(found_entries(&credential, term))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_website_is_looked_for_by_its_host() {
        for (typed, term) in [
            ("github.com", "github.com"),
            (" github.com ", "github.com"),
            ("https://github.com", "github.com"),
            ("https://github.com/login?next=/x#top", "github.com"),
            ("api.example.com:8443/v1", "api.example.com:8443"),
            ("https://", ""),
            ("/path/only", ""),
        ] {
            assert_eq!(website_term(typed), term, "{typed}");
        }
    }

    #[test]
    fn parse_fingerprint_takes_32_hex_bytes_only() {
        let fp = parse_fingerprint(&hex::encode([42u8; 32])).expect("32 bytes");
        assert_eq!(fp.0, [42u8; 32]);
        for bad in [hex::encode([1u8; 16]), "zz".into(), String::new()] {
            assert!(parse_fingerprint(&bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn connection_data_round_trip() {
        let cd = BitwardenConnectionData {
            fingerprint: Some("abc123".to_string()),
            key_data: Some(vec![1, 2, 3, 4]),
            transport_state: Some(vec![5, 6, 7]),
        };
        let back: BitwardenConnectionData =
            serde_json::from_value(serde_json::to_value(&cd).unwrap()).unwrap();
        assert_eq!(back.fingerprint, cd.fingerprint);
        assert_eq!(back.key_data, cd.key_data);
        assert_eq!(back.transport_state, cd.transport_state);

        let empty: BitwardenConnectionData = serde_json::from_value(
            serde_json::to_value(BitwardenConnectionData::default()).unwrap(),
        )
        .unwrap();
        assert!(empty.fingerprint.is_none() && empty.key_data.is_none());
    }

    #[test]
    fn connect_params_take_the_pairing_code_and_nothing_else() {
        assert!(ConnectParams::deserialize(&serde_json::json!({ "pairingCode": "x" })).is_ok());
        for bad in [
            serde_json::json!({}),
            serde_json::json!({ "psk_hex": "a", "fingerprint_hex": "b" }),
            serde_json::json!({ "pairingCode": "x", "extra": true }),
        ] {
            assert!(ConnectParams::deserialize(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_reference_splits_into_item_and_field() {
        let r = parse_ref("bw://item-1/username").unwrap();
        assert_eq!(ref_parts(&r), Some(("item-1", Field::Username)));
    }

    fn credential(id: Option<&str>) -> CredentialData {
        CredentialData {
            username: Some("me@example.com".into()),
            password: Some(zeroize::Zeroizing::new("hunter2".into())),
            totp: None,
            uri: Some("https://api.example.com/login".into()),
            notes: None,
            credential_id: id.map(str::to_string),
            domain: None,
        }
    }

    #[test]
    fn a_value_comes_only_from_the_item_named() {
        assert_eq!(
            field_value(credential(Some("i1")), "i1", Field::Password).unwrap(),
            "hunter2"
        );
        assert_eq!(
            field_value(credential(Some("i1")), "i1", Field::Username).unwrap(),
            "me@example.com"
        );
        assert!(field_value(credential(Some("other")), "i1", Field::Password).is_none());
    }

    #[test]
    fn a_found_login_answers_its_two_fields_by_name() {
        let entries = found_entries(&credential(Some("i1")), "example.com");
        let refs: Vec<_> = entries
            .iter()
            .filter_map(|e| e.source_ref.as_deref())
            .collect();
        assert_eq!(refs, ["bw://i1/password", "bw://i1/username"]);
        assert!(entries
            .iter()
            .all(|e| e.detail.as_deref() == Some("me@example.com \u{b7} api.example.com")));
        // No item id, or one a reference cannot carry: nothing to pick.
        assert!(found_entries(&credential(None), "example.com").is_empty());
        assert!(found_entries(&credential(Some("../x")), "example.com").is_empty());
    }

    #[test]
    fn errors_map_to_what_the_caller_does_next() {
        assert_eq!(
            request_error(&ClientError::CredentialRequestFailed("no".into())),
            SourceError::NotFound
        );
        assert_eq!(
            request_error(&ClientError::Timeout("t".into())),
            SourceError::Unavailable
        );
        assert_eq!(
            pairing_error(&ClientError::HandshakeFailed("h".into())),
            SourceError::Rejected
        );
        assert_eq!(
            pairing_error(&ClientError::ConnectionFailed("c".into())),
            SourceError::Unavailable
        );
        // No handshake in time: the code entered is refused, not an outage.
        assert_eq!(
            pairing_error(&ClientError::Timeout("t".into())),
            SourceError::Rejected
        );
    }

    // ── Cross-instance revocation, over a real Postgres ─────────────────
    //
    // Two providers over one database stand in for two gateway instances.
    // Pairing dials the relay, so these write the row the way a pairing
    // does and drive the session machinery directly.

    use crate::test_support::{seed_workspace, test_crypto, test_pool};
    use crate::ExternalSourceService;
    use ap_client::{ConnectionInfo, ConnectionStore};

    fn provider(pool: &PgPool, crypto: &Arc<CryptoService>) -> BitwardenSourceProvider {
        BitwardenSourceProvider::new(
            BitwardenConfig {
                // Never dialed: these tests never open a client.
                proxy_url: "ws://127.0.0.1:9".into(),
            },
            pool.clone(),
            Arc::clone(crypto),
        )
    }

    /// Write a paired row with a fresh identity, the way `connect` does;
    /// returns the identity's fingerprint.
    async fn write_pairing(pool: &PgPool, crypto: &CryptoService, vault_id: &str) -> String {
        let identity = BitwardenIdentityProvider::generate();
        let cd = BitwardenConnectionData {
            fingerprint: Some(hex::encode([7u8; 32])),
            key_data: Some(identity.to_cose()),
            transport_state: None,
        };
        let (org_id, row_id) = db::find_external_source_owner(pool, vault_id, PROVIDER)
            .await
            .expect("owner")
            .expect("vault");
        let owner = ExternalSourceOwner { org_id, row_id };
        let sealed = encrypt_connection_data(crypto, &cd, &owner)
            .await
            .expect("encrypt");
        db::upsert_external_source(
            pool,
            &owner.row_id,
            vault_id,
            PROVIDER,
            "paired",
            Some(&sealed),
        )
        .await
        .expect("upsert");
        hex::encode(identity.fingerprint().0)
    }

    async fn identity_served(p: &BitwardenSourceProvider, vault_id: &str) -> Option<String> {
        p.session(vault_id)
            .await
            .expect("load session")
            .map(|live| hex::encode(live.state.identity.fingerprint().0))
    }

    #[tokio::test]
    async fn a_new_pairing_on_another_instance_replaces_the_cached_identity() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbw1").await;
        let crypto = test_crypto();
        let b = provider(&pool, &crypto);

        let first = write_pairing(&pool, &crypto, &vault).await;
        assert_eq!(identity_served(&b, &vault).await, Some(first));
        let second = write_pairing(&pool, &crypto, &vault).await;
        assert_eq!(identity_served(&b, &vault).await, Some(second));
    }

    #[tokio::test]
    async fn a_disconnect_on_another_instance_drops_the_cached_session() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbw2").await;
        let crypto = test_crypto();
        let a = Arc::new(provider(&pool, &crypto));
        let b = provider(&pool, &crypto);
        let service_a = ExternalSourceService::new(vec![a], pool.clone());

        write_pairing(&pool, &crypto, &vault).await;
        assert!(identity_served(&b, &vault).await.is_some());

        assert_eq!(service_a.disconnect(&vault, PROVIDER).await, Ok(true));

        assert_eq!(identity_served(&b, &vault).await, None);
        assert!(!b.sessions.holds(&vault));
        let source_ref = parse_ref("bw://item/password").unwrap();
        assert_eq!(
            b.resolve(&vault, &source_ref).await.err(),
            Some(SourceError::NotConnected)
        );
    }

    #[tokio::test]
    async fn the_sessions_own_write_through_does_not_invalidate_it() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbw3").await;
        let crypto = test_crypto();
        let b = provider(&pool, &crypto);

        write_pairing(&pool, &crypto, &vault).await;
        let live = b.session(&vault).await.expect("load").expect("session");

        // The relay client stores transport state through the session's
        // store mid-pairing and on reconnect. That write moves the row's
        // generation; the session must move with it.
        let mut store = BitwardenConnectionStore::new(
            pool.clone(),
            vault.clone(),
            Some(live.state.identity.to_cose()),
            Arc::clone(&crypto),
            live.state.connection_data.as_ref(),
            live.state.owner.clone(),
            live.state.link(),
        );
        store
            .save(ConnectionInfo {
                fingerprint: IdentityFingerprint([7u8; 32]),
                name: None,
                cached_at: 0,
                last_connected_at: 0,
                transport_state: None,
            })
            .await
            .expect("save");

        let again = b.session(&vault).await.expect("load").expect("session");
        assert!(
            Arc::ptr_eq(&live, &again),
            "a session must not read its own write-through as a new pairing"
        );

        // A write from ANOTHER instance still supersedes it.
        write_pairing(&pool, &crypto, &vault).await;
        let after = b.session(&vault).await.expect("load").expect("session");
        assert!(!Arc::ptr_eq(&live, &after));
    }

    #[tokio::test]
    async fn a_database_error_fails_closed_and_keeps_the_session() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbw4").await;
        let crypto = test_crypto();
        write_pairing(&pool, &crypto, &vault).await;

        let url = std::env::var("GATEWAY_TEST_DATABASE_URL").expect("url");
        let b_pool = db::create_pool(&url).await.expect("pool");
        let b = provider(&b_pool, &crypto);
        assert!(identity_served(&b, &vault).await.is_some());

        b_pool.close().await;
        assert!(b.session(&vault).await.is_err());
        let source_ref = parse_ref("bw://item/password").unwrap();
        assert_eq!(
            b.resolve(&vault, &source_ref).await.err(),
            Some(SourceError::Unavailable)
        );
        assert!(
            b.sessions.holds(&vault),
            "a database blip must not tear it down"
        );
    }

    // ── Replacing a connection ──────────────────────────────────────────

    /// A well-formed pairing code. The relay in these tests is never
    /// reachable, so pairing with it fails before any handshake.
    fn pairing_code() -> serde_json::Value {
        serde_json::json!({ "pairingCode": format!("{}_{}", "ab".repeat(32), "cd".repeat(32)) })
    }

    async fn row(
        pool: &PgPool,
        vault_id: &str,
    ) -> Option<(db::ExternalSourceGeneration, serde_json::Value)> {
        db::find_external_source(pool, vault_id, PROVIDER)
            .await
            .expect("read")
            .map(|r| (r.generation, r.connection_data.expect("data")))
    }

    fn info(fingerprint: [u8; 32]) -> ConnectionInfo {
        ConnectionInfo {
            fingerprint: IdentityFingerprint(fingerprint),
            name: None,
            cached_at: 0,
            last_connected_at: 0,
            transport_state: None,
        }
    }

    fn store_of(
        pool: &PgPool,
        crypto: &Arc<CryptoService>,
        vault_id: &str,
        session: &BwSession,
    ) -> BitwardenConnectionStore {
        BitwardenConnectionStore::new(
            pool.clone(),
            vault_id.to_string(),
            Some(session.identity.to_cose()),
            Arc::clone(crypto),
            session.connection_data.as_ref(),
            session.owner.clone(),
            session.link(),
        )
    }

    #[tokio::test]
    async fn a_failed_pairing_leaves_the_working_connection_untouched() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbw5").await;
        let crypto = test_crypto();
        let p = provider(&pool, &crypto);
        write_pairing(&pool, &crypto, &vault).await;
        let live = p.session(&vault).await.expect("load").expect("session");
        let before = row(&pool, &vault).await.expect("a row");

        assert_eq!(
            p.connect(&vault, &pairing_code()).await.err(),
            Some(SourceError::Unavailable)
        );

        assert_eq!(
            row(&pool, &vault).await,
            Some(before),
            "same generation and data"
        );
        let still = p.sessions.peek(&vault).expect("still installed");
        assert!(Arc::ptr_eq(&live, &still));
        let again = p.session(&vault).await.expect("load").expect("session");
        assert!(Arc::ptr_eq(&live, &again), "and still current");
    }

    #[tokio::test]
    async fn a_failed_first_pairing_writes_no_row() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbw6").await;
        let crypto = test_crypto();
        let p = provider(&pool, &crypto);

        assert!(p.connect(&vault, &pairing_code()).await.is_err());
        assert_eq!(row(&pool, &vault).await, None);
        assert!(!p.sessions.holds(&vault));
    }

    #[tokio::test]
    async fn a_proven_pairing_writes_its_held_data_once_and_replaces_the_old_session() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbw7").await;
        let crypto = test_crypto();
        let p = provider(&pool, &crypto);
        write_pairing(&pool, &crypto, &vault).await;
        let old = p.session(&vault).await.expect("load").expect("session");
        let before = row(&pool, &vault).await.expect("a row");

        // A new pairing in flight: its store's writes are held, the row is not touched.
        let (org_id, row_id) = db::find_external_source_owner(&pool, &vault, PROVIDER)
            .await
            .expect("owner")
            .expect("vault");
        let identity = BitwardenIdentityProvider::generate();
        let fresh = BitwardenConnectionData {
            fingerprint: Some(hex::encode([9u8; 32])),
            key_data: Some(identity.to_cose()),
            transport_state: None,
        };
        let session = BwSession::new(
            identity,
            None,
            Some(fresh),
            ExternalSourceOwner { org_id, row_id },
            Persist::Held(None),
        );
        let mut store = store_of(&pool, &crypto, &vault, &session);
        store.save(info([9u8; 32])).await.expect("save");
        assert_eq!(
            row(&pool, &vault).await,
            Some(before.clone()),
            "held, not written"
        );

        p.commit(&vault, &session).await.expect("commit");
        let (generation, data) = row(&pool, &vault).await.expect("a row");
        assert_ne!(generation, before.0);
        let owner = session.owner.clone();
        let written = decrypt_connection_data(&crypto, &data, &owner)
            .await
            .expect("open");
        assert_eq!(written.fingerprint, Some(hex::encode([9u8; 32])));
        assert_eq!(session.generation(), Some(generation));

        let new_fp = hex::encode(session.identity.fingerprint().0);
        let live = p.sessions.install(&vault, session);
        assert!(!Arc::ptr_eq(&old, &live));
        assert_eq!(identity_served(&p, &vault).await, Some(new_fp));
        // The old session is closed in the background.
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while old.state.client.try_lock().is_err() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the old session is let go");
        assert!(old.state.client.lock().await.is_none());

        // From here the store writes to the row, at the committed generation.
        store.save(info([9u8; 32])).await.expect("save");
        assert_ne!(row(&pool, &vault).await.expect("row").0, generation);
        assert_eq!(
            row(&pool, &vault).await.expect("row").0,
            live.state.generation().expect("gen")
        );
    }

    #[tokio::test]
    async fn a_late_write_of_a_replaced_session_changes_nothing() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbw8").await;
        let crypto = test_crypto();
        let p = provider(&pool, &crypto);
        write_pairing(&pool, &crypto, &vault).await;
        let old = p.session(&vault).await.expect("load").expect("session");
        let mut old_store = store_of(&pool, &crypto, &vault, &old.state);

        // Another pairing replaces the row.
        write_pairing(&pool, &crypto, &vault).await;
        let newer = row(&pool, &vault).await.expect("a row");

        old_store.save(info([7u8; 32])).await.expect("save");
        assert_eq!(
            row(&pool, &vault).await,
            Some(newer),
            "the newer pairing stands"
        );
    }

    // ── A real pairing and real questions, over a relay in memory ─────────
    //
    // A listener (ap-client's own `UserClient`, as `aac listen` runs it) and
    // the providers meet on a relay in memory, so a pairing, a restore from
    // the row and a question run end to end. Two providers over one
    // database stand in for two gateway instances.

    use ap_client::{
        CredentialRequestReply, MemoryConnectionStore, MemoryIdentityProvider, UserClient,
        UserClientHandle, UserClientRequest,
    };
    use ap_proxy_client::IncomingMessage;
    use ap_proxy_protocol::{IdentityKeyPair, RendezvousCode};
    use std::collections::HashMap;

    /// The login the listener holds.
    const ITEM: &str = "item-1";

    type Peers = HashMap<IdentityFingerprint, Vec<mpsc::UnboundedSender<IncomingMessage>>>;

    /// Sends each message to every connection of its destination, as the
    /// relay does (two instances of one gateway hold one identity).
    #[derive(Clone, Default)]
    struct MemRelay {
        peers: Arc<std::sync::Mutex<Peers>>,
    }

    impl MemRelay {
        fn connection(&self) -> Box<dyn ProxyClient> {
            Box::new(MemConnection {
                relay: self.clone(),
                own: None,
            })
        }

        /// Close every connection of `fingerprint`, as a relay restart does.
        fn close(&self, fingerprint: &IdentityFingerprint) {
            self.peers.lock().expect("peers").remove(fingerprint);
        }
    }

    struct MemConnection {
        relay: MemRelay,
        own: Option<IdentityFingerprint>,
    }

    #[async_trait]
    impl ProxyClient for MemConnection {
        async fn connect(
            &mut self,
            identity: IdentityKeyPair,
        ) -> Result<mpsc::UnboundedReceiver<IncomingMessage>, ClientError> {
            let fingerprint = identity.identity().fingerprint();
            let (tx, rx) = mpsc::unbounded_channel();
            self.relay
                .peers
                .lock()
                .expect("peers")
                .entry(fingerprint)
                .or_default()
                .push(tx);
            self.own = Some(fingerprint);
            Ok(rx)
        }

        async fn request_rendezvous(&self) -> Result<(), ClientError> {
            Err(ClientError::NotInitialized)
        }

        async fn request_identity(&self, _code: RendezvousCode) -> Result<(), ClientError> {
            Err(ClientError::NotInitialized)
        }

        async fn send_to(
            &self,
            destination: IdentityFingerprint,
            payload: Vec<u8>,
        ) -> Result<(), ClientError> {
            let source = self.own.ok_or(ClientError::NotInitialized)?;
            let peers = self.relay.peers.lock().expect("peers");
            for tx in peers.get(&destination).into_iter().flatten() {
                // A connection whose client is gone just misses it.
                let _ = tx.send(IncomingMessage::Send {
                    source,
                    destination,
                    payload: payload.clone(),
                });
            }
            Ok(())
        }

        async fn disconnect(&mut self) -> Result<(), ClientError> {
            Ok(())
        }
    }

    /// A listening `aac listen --psk` that approves every question with the
    /// login [`ITEM`]. Returns its client (dropping it stops the listener)
    /// and its pairing code.
    async fn listener(relay: &MemRelay) -> (UserClient, String) {
        let (client, code, _paused) = listener_with_pause(relay).await;
        (client, code)
    }

    /// [`listener`], with a pause: while it is on, every question waits (as
    /// for a person who has not looked yet, or a listener that stopped), and
    /// is answered once it is off.
    async fn listener_with_pause(relay: &MemRelay) -> (UserClient, String, Arc<AtomicBool>) {
        let paused = Arc::new(AtomicBool::new(false));
        let UserClientHandle {
            client,
            notifications,
            mut requests,
        } = UserClient::connect(
            Box::new(MemoryIdentityProvider::new()),
            Box::new(MemoryConnectionStore::new()),
            relay.connection(),
            None,
            None,
        )
        .await
        .expect("the listener connects");
        drop(notifications);
        let pause = Arc::clone(&paused);
        tokio::spawn(async move {
            while let Some(request) = requests.recv().await {
                let UserClientRequest::CredentialRequest { reply, .. } = request else {
                    continue;
                };
                // The reply is kept while paused: a dropped one reads as a refusal.
                let pause = Arc::clone(&pause);
                tokio::spawn(async move {
                    while pause.load(Ordering::Relaxed) {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                    let _ = reply.send(CredentialRequestReply {
                        approved: true,
                        credential: Some(credential(Some(ITEM))),
                        credential_id: Some(ITEM.into()),
                    });
                });
            }
        });
        let code = client
            .get_psk_token(None, false)
            .await
            .expect("a pairing code");
        (client, code, paused)
    }

    /// A gateway instance whose clients dial `relay`.
    fn instance(
        relay: &MemRelay,
        pool: &PgPool,
        crypto: &Arc<CryptoService>,
    ) -> BitwardenSourceProvider {
        let relay = relay.clone();
        BitwardenSourceProvider {
            relay: Arc::new(move || relay.connection()),
            pool: pool.clone(),
            crypto: Arc::clone(crypto),
            sessions: Sessions::new(PROVIDER, pool.clone(), crate::value_cache::ttl_from_env()),
            health: cache::in_memory(),
            request_timeout: REQUEST_TIMEOUT,
        }
    }

    /// How long a test waits for a listener it silenced.
    const QUICK_TIMEOUT: Duration = Duration::from_millis(300);

    /// An instance whose listener health lives in `store`, as instances
    /// sharing Redis do.
    fn instance_sharing(
        relay: &MemRelay,
        pool: &PgPool,
        crypto: &Arc<CryptoService>,
        store: &Arc<dyn CacheStore>,
    ) -> BitwardenSourceProvider {
        instance(relay, pool, crypto).with_store(Arc::clone(store))
    }

    /// Whether the relay connection of the session's client has ended.
    async fn client_closed(live: &Live<BwSession>) -> bool {
        live.state
            .client
            .lock()
            .await
            .as_ref()
            .is_some_and(Link::is_dropped)
    }

    const WEBSITE: EntryQuery<'static> = EntryQuery {
        parent: None,
        search: Some("example.com"),
    };

    fn found_the_login(found: &Result<Vec<SourceEntry>, SourceError>) -> bool {
        found.as_ref().is_ok_and(|entries| {
            entries
                .iter()
                .any(|e| e.source_ref.as_deref() == Some("bw://item-1/password"))
        })
    }

    // The bug this guards: an instance that restores the pairing from the
    // row answered its first question "unavailable", because it waited for
    // a readiness notice that a background task had not yet recorded. One
    // worker thread makes that order certain: a task woken last runs first.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn another_instance_answers_its_first_question_from_the_row() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbwr1").await;
        let crypto = test_crypto();
        let relay = MemRelay::default();
        let (_listener, code) = listener(&relay).await;

        let paired_on = instance(&relay, &pool, &crypto);
        paired_on
            .connect(&vault, &serde_json::json!({ "pairingCode": code }))
            .await
            .expect("paired");

        let password = parse_ref("bw://item-1/password").unwrap();
        for round in 0..10 {
            // A fresh instance each time: nothing in memory, the row only.
            let found = instance(&relay, &pool, &crypto)
                .entries(&vault, WEBSITE)
                .await;
            assert!(found_the_login(&found), "round {round}: {found:?}");
            let value = instance(&relay, &pool, &crypto)
                .resolve(&vault, &password)
                .await;
            assert!(value.is_ok_and(|v| v == "hunter2"), "round {round}");
            assert_eq!(
                instance(&relay, &pool, &crypto).status(&vault).await,
                SourceStatus::CONNECTED,
                "round {round}"
            );
        }
        // The instance that paired answers too.
        assert!(found_the_login(&paired_on.entries(&vault, WEBSITE).await));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_client_the_relay_dropped_is_opened_again() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbwr2").await;
        let crypto = test_crypto();
        let relay = MemRelay::default();
        let (_listener, code) = listener(&relay).await;
        let p = instance(&relay, &pool, &crypto);
        p.connect(&vault, &serde_json::json!({ "pairingCode": code }))
            .await
            .expect("paired");
        assert!(found_the_login(&p.entries(&vault, WEBSITE).await));

        let live = p.connected(&vault).await.expect("session");
        relay.close(&live.state.identity.fingerprint());
        tokio::time::timeout(Duration::from_secs(5), async {
            while !client_closed(&live).await {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the client sees the relay go");

        let found = p.entries(&vault, WEBSITE).await;
        assert!(found_the_login(&found), "{found:?}");
        assert_eq!(p.status(&vault).await, SourceStatus::CONNECTED);
    }

    #[test]
    fn an_item_or_a_refusal_is_an_answer_and_anything_else_is_not() {
        assert!(listener_answered(&Ok::<(), ClientError>(())));
        assert!(listener_answered::<()>(&Err(
            ClientError::CredentialRequestFailed("no".into())
        )));
        assert!(!listener_answered::<()>(&Err(ClientError::Timeout(
            "15s".into()
        ))));
        assert!(!listener_answered::<()>(&Err(ClientError::ChannelClosed)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_question_left_unanswered_reads_offline_on_every_instance() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbwr3").await;
        let crypto = test_crypto();
        let relay = MemRelay::default();
        let (_listener, code, paused) = listener_with_pause(&relay).await;
        let shared = cache::in_memory();
        let mut a = instance_sharing(&relay, &pool, &crypto, &shared);
        a.request_timeout = QUICK_TIMEOUT;
        let b = instance_sharing(&relay, &pool, &crypto, &shared);
        a.connect(&vault, &serde_json::json!({ "pairingCode": code }))
            .await
            .expect("paired");
        assert_eq!(a.status(&vault).await, SourceStatus::CONNECTED);

        // The listener stops answering: a real question times out.
        paused.store(true, Ordering::Relaxed);
        assert_eq!(
            a.entries(&vault, WEBSITE).await.err(),
            Some(SourceError::Unavailable)
        );
        let offline = SourceStatus::with_problem(Problem::ListenerOffline);
        assert_eq!(a.status(&vault).await, offline);
        assert_eq!(b.status(&vault).await, offline, "the other instance agrees");
        assert_eq!(
            instance(&relay, &pool, &crypto).status(&vault).await,
            SourceStatus::CONNECTED,
            "a store of its own knows nothing of it"
        );

        // It answers again, on the other instance: both read connected.
        paused.store(false, Ordering::Relaxed);
        assert!(found_the_login(&b.entries(&vault, WEBSITE).await));
        assert_eq!(a.status(&vault).await, SourceStatus::CONNECTED);
        assert_eq!(b.status(&vault).await, SourceStatus::CONNECTED);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_late_timeout_of_an_earlier_pairing_leaves_the_new_one_connected() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbwr4").await;
        let crypto = test_crypto();
        let relay = MemRelay::default();
        let (_first, code, paused) = listener_with_pause(&relay).await;
        let mut p = instance(&relay, &pool, &crypto);
        p.request_timeout = QUICK_TIMEOUT;
        let p = Arc::new(p);
        p.connect(&vault, &serde_json::json!({ "pairingCode": code }))
            .await
            .expect("paired");

        // A question to the first pairing goes unanswered...
        paused.store(true, Ordering::Relaxed);
        let asking = tokio::spawn({
            let (p, vault) = (Arc::clone(&p), vault.clone());
            async move { p.entries(&vault, WEBSITE).await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        // ...while the vault pairs again, and only then times out.
        let (_second, code) = listener(&relay).await;
        p.connect(&vault, &serde_json::json!({ "pairingCode": code }))
            .await
            .expect("paired again");
        assert_eq!(
            asking.await.expect("the question ends").err(),
            Some(SourceError::Unavailable)
        );
        assert_eq!(p.status(&vault).await, SourceStatus::CONNECTED);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_refusal_is_an_answer() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbwr5").await;
        let crypto = test_crypto();
        let relay = MemRelay::default();
        let (_listener, code) = listener(&relay).await;
        let p = instance(&relay, &pool, &crypto);
        p.connect(&vault, &serde_json::json!({ "pairingCode": code }))
            .await
            .expect("paired");
        let live = p.connected(&vault).await.expect("connected");
        let pairing = live.state.identity.fingerprint();
        let offline = SourceStatus::with_problem(Problem::ListenerOffline);

        let no_answer = Err::<(), _>(ClientError::Timeout("15s".into()));
        p.record_answer(&vault, &pairing, listener_answered(&no_answer))
            .await;
        assert_eq!(p.status(&vault).await, offline);
        // The listener said no such item, or the person said no: it answered.
        let refused = Err::<(), _>(ClientError::CredentialRequestFailed("not found".into()));
        p.record_answer(&vault, &pairing, listener_answered(&refused))
            .await;
        assert_eq!(p.status(&vault).await, SourceStatus::CONNECTED);
    }

    /// Starts reading the login's password through `p` while the listener
    /// is paused, so the read is still waiting when the test moves on.
    async fn read_held_by_the_listener(
        p: &Arc<BitwardenSourceProvider>,
        vault: &str,
        paused: &AtomicBool,
    ) -> tokio::task::JoinHandle<Result<Secret, SourceError>> {
        paused.store(true, Ordering::Relaxed);
        let reading = tokio::spawn({
            let (p, vault) = (Arc::clone(p), vault.to_string());
            async move {
                let password = parse_ref("bw://item-1/password").unwrap();
                p.resolve(&vault, &password).await
            }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        reading
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_value_read_across_a_disconnect_is_never_sent() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbwr6").await;
        let crypto = test_crypto();
        let relay = MemRelay::default();
        let (_listener, code, paused) = listener_with_pause(&relay).await;
        let p = Arc::new(instance(&relay, &pool, &crypto));
        p.connect(&vault, &serde_json::json!({ "pairingCode": code }))
            .await
            .expect("paired");

        let reading = read_held_by_the_listener(&p, &vault, &paused).await;
        // Disconnected on another instance while the person looks.
        db::delete_external_source(&pool, &vault, PROVIDER)
            .await
            .expect("disconnected");
        paused.store(false, Ordering::Relaxed);
        assert_eq!(
            reading.await.expect("the read ends").err(),
            Some(SourceError::Unavailable),
            "approved, but after the disconnect: nothing is sent"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_value_read_across_a_new_pairing_is_never_sent() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let vault = seed_workspace(&pool, "vbwr7").await;
        let crypto = test_crypto();
        let relay = MemRelay::default();
        let (_first, code, paused) = listener_with_pause(&relay).await;
        let p = Arc::new(instance(&relay, &pool, &crypto));
        p.connect(&vault, &serde_json::json!({ "pairingCode": code }))
            .await
            .expect("paired");

        let reading = read_held_by_the_listener(&p, &vault, &paused).await;
        // Paired again, on another instance, with another listener.
        let (_second, code) = listener(&relay).await;
        instance(&relay, &pool, &crypto)
            .connect(&vault, &serde_json::json!({ "pairingCode": code }))
            .await
            .expect("paired again");
        paused.store(false, Ordering::Relaxed);
        assert_eq!(
            reading.await.expect("the read ends").err(),
            Some(SourceError::Unavailable),
            "the earlier pairing's answer is not sent"
        );
        // The next read goes through the new pairing.
        let password = parse_ref("bw://item-1/password").unwrap();
        assert!(p
            .resolve(&vault, &password)
            .await
            .is_ok_and(|v| v == "hunter2"));
    }
}

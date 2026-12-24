//! Internal HTTP client for the Node "Keeper Secrets Manager SDK service".
//!
//! The gateway holds the decrypted KSM config and hands the SDK work
//! (binding a one-time token, checking a config, resolving a `keeper://`
//! reference, listing records and fields by name) to the API over an
//! authenticated internal channel.

use std::sync::OnceLock;
use std::time::Duration;

use serde::Deserialize;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// Binding a one-time token registers a new client with Keeper, which can be
/// slow: the API allows itself up to 2 x 10s for it. It must end inside
/// [`API_CONNECT_WAIT`], with room to seal and store the config, or a bind
/// that succeeds could be stored after the person was told it failed, and
/// its token would already be spent.
const BIND_TIMEOUT: Duration = Duration::from_secs(25);
/// How long the API waits for a connect (`TIMEOUT_MS.connect` in
/// `packages/api/src/lib/gateway-sources.ts`).
#[cfg(test)]
const API_CONNECT_WAIT: Duration = Duration::from_secs(30);

/// A failed internal-API call, by what the caller should do about it. The
/// API's own words are never read: they may carry Keeper's text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeeperError {
    /// The API refused the call (400, 401, 404): a token or config Keeper
    /// does not accept, or a reference or record it cannot read.
    Refused,
    /// Keeper refused the application itself (403, `access_denied`): its
    /// access was revoked or its client removed. Nothing reads until the
    /// vault connects again.
    AccessDenied,
    /// The API is limiting the rate (429).
    RateLimited,
    /// The API or Keeper is unreachable, timed out or failed.
    Unavailable,
}

/// How a pasted KSM config is encoded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigFormat {
    Json,
    Base64,
}

impl ConfigFormat {
    fn name(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Base64 => "base64",
        }
    }
}

/// Where the api-server answers when nothing overrides it — the bare-metal /
/// dev default. Containerized layouts always set `INTERNAL_API_URL` (the
/// self-host compose points it at the api service).
const INTERNAL_API_URL_DEFAULT: &str = "http://localhost:10256";

/// Base URL of the internal Node API: `INTERNAL_API_URL` when set (e.g.
/// `http://api-server:10256`), else loopback.
///
/// Deliberately **not** `APP_URL`. That is the *public* URL users browse to —
/// a different concept, and since it can now name a real external host, using
/// it here would send in-container vault calls out over the internet. Split out
/// so the tests can pass the value in.
fn resolve_internal_api_url(explicit: Option<&str>) -> String {
    explicit
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .unwrap_or(INTERNAL_API_URL_DEFAULT)
        .trim_end_matches('/')
        .to_string()
}

fn internal_api_url() -> &'static str {
    static URL: OnceLock<String> = OnceLock::new();
    URL.get_or_init(|| resolve_internal_api_url(std::env::var("INTERNAL_API_URL").ok().as_deref()))
}

/// Shared secret presented to the internal API as `X-Gateway-Secret`.
fn internal_secret() -> &'static str {
    static SECRET: OnceLock<String> = OnceLock::new();
    SECRET.get_or_init(|| std::env::var("GATEWAY_INTERNAL_SECRET").unwrap_or_default())
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(reqwest::Client::new)
}

/// The API's routes. Fixed paths: a reference, record uid or config travels
/// in the JSON body only, so nothing from a key or a person can reach a URL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    Bind,
    Validate,
    Resolve,
    ListRecords,
    ListFields,
}

impl Op {
    fn name(self) -> &'static str {
        match self {
            Self::Bind => "bind",
            Self::Validate => "validate",
            Self::Resolve => "resolve",
            Self::ListRecords => "list-records",
            Self::ListFields => "list-fields",
        }
    }

    fn url(self, base: &str) -> String {
        format!("{base}/v1/internal/keepersecurity/{}", self.name())
    }

    fn timeout(self) -> Duration {
        match self {
            Self::Bind => BIND_TIMEOUT,
            _ => REQUEST_TIMEOUT,
        }
    }
}

#[derive(Deserialize)]
struct ResolveResponse {
    value: String,
}

#[derive(Deserialize)]
struct ConfigResponse {
    config: String,
}

/// A record shared with the application, by name.
#[derive(Deserialize)]
pub struct KeeperRecord {
    pub uid: String,
    pub title: String,
    #[serde(rename = "type")]
    pub record_type: String,
    /// The shared folder it sits in (`Shared / Team`), when it has one.
    pub folder: Option<String>,
}

/// A field of a record, by name, with the reference that reads it. Never
/// its value.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeeperField {
    #[serde(rename = "ref")]
    pub source_ref: String,
    pub label: String,
    pub field_type: String,
}

#[derive(Deserialize)]
struct Records {
    records: Vec<KeeperRecord>,
}

#[derive(Deserialize)]
struct Fields {
    fields: Vec<KeeperField>,
}

/// Bind a single-use one-time token to a reusable KSM config (JSON). The
/// token is spent by this call, so the caller stores the config it answers.
pub async fn bind(token: &str) -> Result<crypto::Secret, KeeperError> {
    let resp = send(Op::Bind, &serde_json::json!({ "token": token })).await?;
    let body: ConfigResponse = read(resp).await?;
    Ok(crypto::Secret::new(body.config))
}

/// Check a stored KSM config (for `status`).
pub async fn validate(config: &str) -> Result<(), KeeperError> {
    send(Op::Validate, &serde_json::json!({ "config": config }))
        .await
        .map(drop)
}

/// Check a pasted KSM config in `format`, answering it as stored (JSON).
pub async fn validate_pasted(
    config: &str,
    format: ConfigFormat,
) -> Result<crypto::Secret, KeeperError> {
    let resp = send(
        Op::Validate,
        &serde_json::json!({ "config": config, "format": format.name() }),
    )
    .await?;
    let body: ConfigResponse = read(resp).await?;
    Ok(crypto::Secret::new(body.config))
}

/// The plain value a `keeper://` reference names.
pub async fn resolve(config: &str, source_ref: &str) -> Result<crypto::Secret, KeeperError> {
    let resp = send(
        Op::Resolve,
        &serde_json::json!({ "config": config, "keepersecurity_ref": source_ref }),
    )
    .await?;
    let body: ResolveResponse = read(resp).await?;
    Ok(crypto::Secret::new(body.value))
}

/// The records shared with the application.
pub async fn list_records(config: &str) -> Result<Vec<KeeperRecord>, KeeperError> {
    let resp = send(Op::ListRecords, &serde_json::json!({ "config": config })).await?;
    read::<Records>(resp).await.map(|r| r.records)
}

/// A record's fields a key can read, names and references only.
pub async fn list_fields(config: &str, record_uid: &str) -> Result<Vec<KeeperField>, KeeperError> {
    let resp = send(
        Op::ListFields,
        &serde_json::json!({ "config": config, "recordUid": record_uid }),
    )
    .await?;
    read::<Fields>(resp).await.map(|f| f.fields)
}

async fn read<T: serde::de::DeserializeOwned>(resp: reqwest::Response) -> Result<T, KeeperError> {
    resp.json().await.map_err(|e| {
        tracing::warn!(error = %e, "internal Keeper API: unreadable answer");
        KeeperError::Unavailable
    })
}

/// POST one call; a non-success status becomes its [`KeeperError`].
async fn send(op: Op, body: &serde_json::Value) -> Result<reqwest::Response, KeeperError> {
    let resp = http()
        .post(op.url(internal_api_url()))
        .header("X-Gateway-Secret", internal_secret())
        .timeout(op.timeout())
        .json(body)
        .send()
        .await
        .map_err(|e| {
            tracing::warn!(op = op.name(), error = %e, "internal Keeper API unreachable");
            KeeperError::Unavailable
        })?;
    match classify(resp.status()) {
        None => Ok(resp),
        Some(error) => {
            tracing::warn!(op = op.name(), status = %resp.status(), "internal Keeper API refused");
            Err(error)
        }
    }
}

fn classify(status: reqwest::StatusCode) -> Option<KeeperError> {
    match status.as_u16() {
        200..=299 => None,
        400 | 401 | 404 => Some(KeeperError::Refused),
        403 => Some(KeeperError::AccessDenied),
        429 => Some(KeeperError::RateLimited),
        _ => Some(KeeperError::Unavailable),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_route_is_a_fixed_path() {
        for (op, path) in [
            (Op::Bind, "bind"),
            (Op::Validate, "validate"),
            (Op::Resolve, "resolve"),
            (Op::ListRecords, "list-records"),
            (Op::ListFields, "list-fields"),
        ] {
            assert_eq!(
                op.url("http://api:10256"),
                format!("http://api:10256/v1/internal/keepersecurity/{path}")
            );
        }
    }

    #[test]
    fn binding_waits_longer_than_any_other_call() {
        assert_eq!(Op::Bind.timeout(), BIND_TIMEOUT);
        for op in [Op::Validate, Op::Resolve, Op::ListRecords, Op::ListFields] {
            assert_eq!(op.timeout(), REQUEST_TIMEOUT);
        }
    }

    #[test]
    fn a_bind_ends_before_the_api_stops_waiting_for_the_connect() {
        // Room left after the bind to seal the config and write the row.
        assert!(BIND_TIMEOUT + Duration::from_secs(5) <= API_CONNECT_WAIT);
    }

    #[test]
    fn statuses_classify_by_what_the_caller_does_next() {
        use reqwest::StatusCode;
        assert_eq!(classify(StatusCode::OK), None);
        for refused in [400, 401, 404] {
            assert_eq!(
                classify(StatusCode::from_u16(refused).unwrap()),
                Some(KeeperError::Refused)
            );
        }
        assert_eq!(
            classify(StatusCode::FORBIDDEN),
            Some(KeeperError::AccessDenied)
        );
        assert_eq!(
            classify(StatusCode::TOO_MANY_REQUESTS),
            Some(KeeperError::RateLimited)
        );
        for down in [500, 502, 503] {
            assert_eq!(
                classify(StatusCode::from_u16(down).unwrap()),
                Some(KeeperError::Unavailable)
            );
        }
    }

    #[test]
    fn listings_read_names_and_references_only() {
        let records: Records = serde_json::from_value(serde_json::json!({
            "records": [{ "uid": "u1", "title": "GitHub", "type": "login", "folder": "Shared" }]
        }))
        .unwrap();
        assert_eq!(records.records[0].record_type, "login");
        let fields: Fields = serde_json::from_value(serde_json::json!({
            "fields": [{ "ref": "keeper://u1/field/password", "label": "Password", "fieldType": "password" }]
        }))
        .unwrap();
        assert_eq!(fields.fields[0].source_ref, "keeper://u1/field/password");
    }

    #[test]
    fn explicit_internal_url_wins_and_is_trimmed() {
        assert_eq!(
            resolve_internal_api_url(Some("http://api-server:10256/")),
            "http://api-server:10256"
        );
    }

    // The regression guard. This used to fall back to APP_URL — the *public*
    // URL — which, now that APP_URL can name a real external host, would send
    // in-container vault calls out over the internet. Loopback is the only
    // correct answer when nothing explicit is set.
    #[test]
    fn falls_back_to_loopback_never_to_a_public_url() {
        assert_eq!(resolve_internal_api_url(None), INTERNAL_API_URL_DEFAULT);
        assert_eq!(resolve_internal_api_url(Some("")), INTERNAL_API_URL_DEFAULT);
        assert_eq!(
            resolve_internal_api_url(Some("   ")),
            INTERNAL_API_URL_DEFAULT
        );
    }
}

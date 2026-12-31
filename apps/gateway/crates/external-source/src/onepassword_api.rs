//! Internal HTTP client for the Node "1Password SDK service".
//!
//! The gateway holds the decrypted service account token and hands the SDK
//! work (checking a token, resolving an `op://` reference, listing vaults,
//! items and fields by name) to the API over an authenticated internal
//! channel. No subprocess and no third-party binary in the image.

use std::sync::OnceLock;
use std::time::Duration;

use serde::Deserialize;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// A failed internal-API call, by what the caller should do about it. The
/// API's own words are never read: they may carry the provider's text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpError {
    /// The API refused the call (400, 401, 403, 404): a token it does not
    /// accept, or a reference, vault or item it cannot read.
    Refused,
    /// The API is limiting the rate (429).
    RateLimited,
    /// The API is unreachable, timed out or failed.
    Unavailable,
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

/// The API's routes. Fixed paths: a reference, vault or item id travels in
/// the JSON body only, so nothing from a key or a person can reach a URL.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    Validate,
    Resolve,
    ListVaults,
    ListItems,
    ListFields,
}

impl Op {
    fn name(self) -> &'static str {
        match self {
            Self::Validate => "validate",
            Self::Resolve => "resolve",
            Self::ListVaults => "list-vaults",
            Self::ListItems => "list-items",
            Self::ListFields => "list-fields",
        }
    }

    fn url(self, base: &str) -> String {
        format!("{base}/v1/internal/onepassword/{}", self.name())
    }
}

#[derive(Deserialize)]
struct ResolveResponse {
    value: String,
}

/// A 1Password vault, by name.
#[derive(Deserialize)]
pub struct OpVault {
    pub id: String,
    pub title: String,
}

/// An item of a vault, by name.
#[derive(Deserialize)]
pub struct OpItem {
    pub id: String,
    pub title: String,
    pub category: String,
}

/// A field of an item, by name. Never its value.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpField {
    pub id: String,
    pub title: String,
    pub field_type: String,
    pub section_id: Option<String>,
}

#[derive(Deserialize)]
pub struct OpSection {
    pub id: String,
    pub title: String,
}

/// An item's fields and the sections they sit in.
#[derive(Deserialize)]
pub struct OpItemFields {
    pub fields: Vec<OpField>,
    pub sections: Vec<OpSection>,
}

#[derive(Deserialize)]
struct Vaults {
    vaults: Vec<OpVault>,
}

#[derive(Deserialize)]
struct Items {
    items: Vec<OpItem>,
}

/// Check a service account token (at connect time and for `status`).
pub async fn validate(token: &str) -> Result<(), OpError> {
    send(Op::Validate, &serde_json::json!({ "token": token }))
        .await
        .map(drop)
}

/// The plain value an `op://` reference names.
pub async fn resolve(token: &str, op_ref: &str) -> Result<crypto::Secret, OpError> {
    let resp = send(
        Op::Resolve,
        &serde_json::json!({ "token": token, "op_ref": op_ref }),
    )
    .await?;
    let body: ResolveResponse = read(resp).await?;
    Ok(crypto::Secret::new(body.value))
}

/// The vaults the service account can read.
pub async fn list_vaults(token: &str) -> Result<Vec<OpVault>, OpError> {
    let resp = send(Op::ListVaults, &serde_json::json!({ "token": token })).await?;
    read::<Vaults>(resp).await.map(|v| v.vaults)
}

/// The live items of a vault.
pub async fn list_items(token: &str, vault_id: &str) -> Result<Vec<OpItem>, OpError> {
    let resp = send(
        Op::ListItems,
        &serde_json::json!({ "token": token, "vaultId": vault_id }),
    )
    .await?;
    read::<Items>(resp).await.map(|i| i.items)
}

/// An item's fields, names and types only.
pub async fn list_fields(
    token: &str,
    vault_id: &str,
    item_id: &str,
) -> Result<OpItemFields, OpError> {
    let resp = send(
        Op::ListFields,
        &serde_json::json!({ "token": token, "vaultId": vault_id, "itemId": item_id }),
    )
    .await?;
    read(resp).await
}

async fn read<T: serde::de::DeserializeOwned>(resp: reqwest::Response) -> Result<T, OpError> {
    resp.json().await.map_err(|e| {
        tracing::warn!(error = %e, "internal 1Password API: unreadable answer");
        OpError::Unavailable
    })
}

/// POST one call; a non-success status becomes its [`OpError`].
async fn send(op: Op, body: &serde_json::Value) -> Result<reqwest::Response, OpError> {
    let resp = http()
        .post(op.url(internal_api_url()))
        .header("X-Gateway-Secret", internal_secret())
        .timeout(REQUEST_TIMEOUT)
        .json(body)
        .send()
        .await
        .map_err(|e| {
            tracing::warn!(op = op.name(), error = %e, "internal 1Password API unreachable");
            OpError::Unavailable
        })?;
    match classify(resp.status()) {
        None => Ok(resp),
        Some(error) => {
            tracing::warn!(op = op.name(), status = %resp.status(), "internal 1Password API refused");
            Err(error)
        }
    }
}

fn classify(status: reqwest::StatusCode) -> Option<OpError> {
    match status.as_u16() {
        200..=299 => None,
        400 | 401 | 403 | 404 => Some(OpError::Refused),
        429 => Some(OpError::RateLimited),
        _ => Some(OpError::Unavailable),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_route_is_a_fixed_path() {
        for (op, path) in [
            (Op::Validate, "validate"),
            (Op::Resolve, "resolve"),
            (Op::ListVaults, "list-vaults"),
            (Op::ListItems, "list-items"),
            (Op::ListFields, "list-fields"),
        ] {
            assert_eq!(
                op.url("http://api:10256"),
                format!("http://api:10256/v1/internal/onepassword/{path}")
            );
        }
    }

    #[test]
    fn statuses_classify_by_what_the_caller_does_next() {
        use reqwest::StatusCode;
        assert_eq!(classify(StatusCode::OK), None);
        for refused in [400, 401, 403, 404] {
            assert_eq!(
                classify(StatusCode::from_u16(refused).unwrap()),
                Some(OpError::Refused)
            );
        }
        assert_eq!(
            classify(StatusCode::TOO_MANY_REQUESTS),
            Some(OpError::RateLimited)
        );
        for down in [500, 502, 503] {
            assert_eq!(
                classify(StatusCode::from_u16(down).unwrap()),
                Some(OpError::Unavailable)
            );
        }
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
    //
    // Asserted through the parameter rather than by setting APP_URL in the
    // environment: the resolver takes its only input as an argument, so there is
    // nothing for an env var to reach, and mutating process-wide env here would
    // race the sibling suites that read APP_URL through a cached `OnceLock`.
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

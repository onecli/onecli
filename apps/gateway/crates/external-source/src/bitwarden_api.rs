//! HTTP client for Bitwarden Secrets Manager: the sign-in on the identity
//! server, and the reads on the API (projects, a project's secrets, every
//! secret, one secret).
//!
//! Its egress is fixed. It talks to Bitwarden's own hosts for a region, or
//! to the one server the operator names, follows no redirect and reads no
//! answer past a size cap. Every id that reaches a URL is a UUID, checked
//! here again. Nothing Bitwarden answers is logged or returned as text:
//! a failure is one of [`BwError`]'s fixed kinds.
//!
//! Names and values come back sealed. Opening them is the caller's
//! ([`crate::bitwarden_crypto`]).

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use crypto::Secret;
use serde::{Deserialize, Serialize};

use crate::bitwarden_crypto::is_uuid;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// The largest sign-in answer or single secret read.
const SMALL_ANSWER: usize = 256 * 1024;
/// The largest listing read. A listed secret is about 600 bytes, so tens of
/// thousands of them fit.
const LISTING_ANSWER: usize = 32 * 1024 * 1024;
/// How long a sign-in is used when its answer names no lifetime.
const DEFAULT_LIFETIME: Duration = Duration::from_secs(60 * 60);
/// The longest a sign-in is used, whatever lifetime its answer names.
const MAX_LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);
/// The scope a machine account signs in with.
const SCOPE: &str = "api.secrets";

/// A failed call, by what the caller should do about it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BwError {
    /// The identity server refused the token (400, 401).
    Refused,
    /// The API does not know the sign-in any more (401): sign in again.
    SignedOut,
    /// Nothing readable has that id (400, 403, 404).
    NotFound,
    /// Bitwarden is limiting the rate (429).
    RateLimited,
    /// Bitwarden is unreachable, timed out, failed, or answered something
    /// this client does not read.
    Unavailable,
}

/// A region of Bitwarden's cloud. A token does not say which it is from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Region {
    Us,
    Eu,
}

impl Region {
    /// Every region, in the order a new token is tried.
    pub(crate) const ALL: [Self; 2] = [Self::Us, Self::Eu];

    fn domain(self) -> &'static str {
        match self {
            Self::Us => "bitwarden.com",
            Self::Eu => "bitwarden.eu",
        }
    }
}

/// Where one Bitwarden answers: its identity server and its API, each
/// without a trailing slash.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Endpoints {
    identity: String,
    api: String,
}

impl Endpoints {
    /// Bitwarden's cloud in `region`.
    pub(crate) fn cloud(region: Region) -> Self {
        let domain = region.domain();
        Self {
            identity: format!("https://identity.{domain}"),
            api: format!("https://api.{domain}"),
        }
    }

    /// A server the operator runs, at `base` (checked by
    /// [`server_url`]): its identity server and API sit under it.
    pub(crate) fn server(base: &str) -> Self {
        Self {
            identity: format!("{base}/identity"),
            api: format!("{base}/api"),
        }
    }
}

/// `raw` as the base address of a Bitwarden server: `https`, or `http` on
/// this machine only, with a host and no credentials, query or fragment.
/// Answers it without a trailing slash, or `None` when it is not one. A
/// token must never travel in the clear or to an address read wrongly.
pub(crate) fn server_url(raw: &str) -> Option<String> {
    let url = reqwest::Url::parse(raw.trim()).ok()?;
    let host = url.host_str()?;
    let local = matches!(host, "localhost" | "127.0.0.1" | "[::1]");
    let scheme_ok = match url.scheme() {
        "https" => true,
        "http" => local,
        _ => false,
    };
    let plain = url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    (scheme_ok && plain).then(|| url.as_str().trim_end_matches('/').to_string())
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(REQUEST_TIMEOUT)
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent("OneCLI-Gateway")
            .build()
            .expect("build the Bitwarden HTTP client")
    })
}

/// A sign-in's answer.
pub(crate) struct SignIn {
    /// What the API takes as `Authorization: Bearer`.
    pub(crate) bearer: Secret,
    /// How long the bearer is good for, a day at most.
    pub(crate) lifetime: Duration,
    /// The token's organization, a lowercase UUID.
    pub(crate) organization_id: String,
    /// The organization key, sealed under the token's own key.
    pub(crate) encrypted_payload: String,
}

#[derive(Deserialize)]
struct TokenAnswer {
    access_token: Secret,
    expires_in: Option<u64>,
    encrypted_payload: String,
}

/// Sign a machine account in with its token's client id and secret.
pub(crate) async fn sign_in(
    endpoints: &Endpoints,
    client_id: &str,
    client_secret: &Secret,
) -> Result<SignIn, BwError> {
    let response = http()
        .post(format!("{}/connect/token", endpoints.identity))
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&[
            ("scope", SCOPE),
            ("client_id", client_id),
            ("client_secret", client_secret.expose()),
            ("grant_type", "client_credentials"),
        ])
        .send()
        .await
        .map_err(|_| BwError::Unavailable)?;
    match response.status().as_u16() {
        200 => {}
        // What the identity server says of a token it does not take. A 403
        // is not its answer: something in front of it refused the caller.
        400 | 401 => return Err(BwError::Refused),
        429 => return Err(BwError::RateLimited),
        _ => return Err(BwError::Unavailable),
    }
    let answer: TokenAnswer = read(response, SMALL_ANSWER).await?;
    let organization_id =
        organization_of(answer.access_token.expose()).ok_or(BwError::Unavailable)?;
    Ok(SignIn {
        bearer: answer.access_token,
        lifetime: answer
            .expires_in
            .map_or(DEFAULT_LIFETIME, Duration::from_secs)
            .min(MAX_LIFETIME),
        organization_id,
        encrypted_payload: answer.encrypted_payload,
    })
}

/// The organization a bearer is for: the `organization` claim of the JWT.
/// The signature is not checked here. The bearer came over TLS from the
/// identity server, and the API checks it on every call.
fn organization_of(bearer: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Claims {
        organization: String,
    }
    let claims = bearer.split('.').nth(1)?;
    let claims: Claims = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).ok()?).ok()?;
    is_uuid(&claims.organization).then(|| claims.organization.to_ascii_lowercase())
}

/// A project, with its name still sealed.
#[derive(Deserialize)]
pub(crate) struct SealedProject {
    pub(crate) id: String,
    pub(crate) name: String,
}

/// A secret as a listing gives it: its name (`key`) still sealed, the
/// projects it is in, and no value.
#[derive(Deserialize)]
pub(crate) struct SealedSecretName {
    pub(crate) id: String,
    pub(crate) key: String,
    projects: Option<Vec<InProject>>,
}

#[derive(Deserialize)]
struct InProject {
    id: String,
}

/// The `secrets` that are in none of `projects`: shared with the machine
/// account one by one.
pub(crate) fn outside<'a>(
    secrets: &'a [SealedSecretName],
    projects: &[SealedProject],
) -> impl Iterator<Item = &'a SealedSecretName> {
    // An id is a UUID, whose case says nothing.
    let known: HashSet<String> = projects
        .iter()
        .map(|project| project.id.to_ascii_lowercase())
        .collect();
    secrets.iter().filter(move |secret| {
        !secret
            .projects
            .iter()
            .flatten()
            .any(|of| known.contains(&of.id.to_ascii_lowercase()))
    })
}

#[derive(Deserialize)]
struct Projects {
    data: Vec<SealedProject>,
}

#[derive(Deserialize)]
struct SecretNames {
    secrets: Vec<SealedSecretName>,
}

#[derive(Deserialize)]
struct SealedSecret {
    value: String,
}

/// The projects the machine account can read.
pub(crate) async fn projects(
    endpoints: &Endpoints,
    bearer: &Secret,
    organization_id: &str,
) -> Result<Vec<SealedProject>, BwError> {
    let path = format!("organizations/{}/projects", uuid(organization_id)?);
    get::<Projects>(endpoints, bearer, &path, LISTING_ANSWER)
        .await
        .map(|answer| answer.data)
}

/// The secrets of one project, by name.
pub(crate) async fn project_secrets(
    endpoints: &Endpoints,
    bearer: &Secret,
    project_id: &str,
) -> Result<Vec<SealedSecretName>, BwError> {
    let path = format!("projects/{}/secrets", uuid(project_id)?);
    get::<SecretNames>(endpoints, bearer, &path, LISTING_ANSWER)
        .await
        .map(|answer| answer.secrets)
}

/// Every secret the machine account can read, by name: those of its
/// projects, and those shared with it one by one, which no project lists.
pub(crate) async fn secrets(
    endpoints: &Endpoints,
    bearer: &Secret,
    organization_id: &str,
) -> Result<Vec<SealedSecretName>, BwError> {
    let path = format!("organizations/{}/secrets", uuid(organization_id)?);
    get::<SecretNames>(endpoints, bearer, &path, LISTING_ANSWER)
        .await
        .map(|answer| answer.secrets)
}

/// One secret's value, still sealed.
pub(crate) async fn secret_value(
    endpoints: &Endpoints,
    bearer: &Secret,
    secret_id: &str,
) -> Result<String, BwError> {
    let path = format!("secrets/{}", uuid(secret_id)?);
    get::<SealedSecret>(endpoints, bearer, &path, SMALL_ANSWER)
        .await
        .map(|answer| answer.value)
}

/// `id` when it is a UUID, the only thing this client puts in a path.
fn uuid(id: &str) -> Result<&str, BwError> {
    is_uuid(id).then_some(id).ok_or(BwError::NotFound)
}

async fn get<T: serde::de::DeserializeOwned>(
    endpoints: &Endpoints,
    bearer: &Secret,
    path: &str,
    cap: usize,
) -> Result<T, BwError> {
    let response = http()
        .get(format!("{}/{path}", endpoints.api))
        .header(reqwest::header::ACCEPT, "application/json")
        .bearer_auth(bearer.expose())
        .send()
        .await
        .map_err(|_| BwError::Unavailable)?;
    match response.status().as_u16() {
        200 => read(response, cap).await,
        401 => Err(BwError::SignedOut),
        400 | 403 | 404 => Err(BwError::NotFound),
        429 => Err(BwError::RateLimited),
        _ => Err(BwError::Unavailable),
    }
}

/// The JSON body of `response`, read up to `cap` bytes. A longer or
/// unreadable body is [`BwError::Unavailable`].
async fn read<T: serde::de::DeserializeOwned>(
    mut response: reqwest::Response,
    cap: usize,
) -> Result<T, BwError> {
    let too_long = |len: usize| len > cap;
    if response
        .content_length()
        .is_some_and(|len| usize::try_from(len).map_or(true, too_long))
    {
        return Err(BwError::Unavailable);
    }
    // Wiped when dropped: a sign-in answer and a secret's sealed value pass
    // through here.
    let mut body = zeroize::Zeroizing::new(Vec::new());
    while let Some(chunk) = response.chunk().await.map_err(|_| BwError::Unavailable)? {
        if too_long(body.len() + chunk.len()) {
            return Err(BwError::Unavailable);
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| BwError::Unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cloud_is_bitwardens_own_hosts() {
        assert_eq!(
            Endpoints::cloud(Region::Us),
            Endpoints {
                identity: "https://identity.bitwarden.com".into(),
                api: "https://api.bitwarden.com".into(),
            }
        );
        assert_eq!(
            Endpoints::cloud(Region::Eu),
            Endpoints {
                identity: "https://identity.bitwarden.eu".into(),
                api: "https://api.bitwarden.eu".into(),
            }
        );
        assert_eq!(
            Endpoints::server("https://vault.example.com"),
            Endpoints {
                identity: "https://vault.example.com/identity".into(),
                api: "https://vault.example.com/api".into(),
            }
        );
    }

    #[test]
    fn a_region_is_stored_as_its_lowercase_name() {
        assert_eq!(serde_json::to_value(Region::Eu).unwrap(), "eu");
        assert_eq!(
            serde_json::from_value::<Region>("us".into()).unwrap(),
            Region::Us
        );
        assert!(serde_json::from_value::<Region>("mars".into()).is_err());
    }

    #[test]
    fn a_server_address_is_https_or_this_machine() {
        for (raw, base) in [
            ("https://vault.example.com", "https://vault.example.com"),
            ("https://vault.example.com/", "https://vault.example.com"),
            (
                " https://vault.example.com/bw/ ",
                "https://vault.example.com/bw",
            ),
            (
                "https://vault.example.com:8443",
                "https://vault.example.com:8443",
            ),
            ("http://127.0.0.1:4010", "http://127.0.0.1:4010"),
            ("http://localhost:4010/", "http://localhost:4010"),
            ("http://[::1]:4010", "http://[::1]:4010"),
        ] {
            assert_eq!(server_url(raw).as_deref(), Some(base), "{raw}");
        }
        for bad in [
            "",
            "vault.example.com",
            "http://vault.example.com",
            "http://10.0.0.5:8080",
            "ftp://vault.example.com",
            "https://user:pass@vault.example.com",
            "https://user@vault.example.com",
            "https://vault.example.com/?x=1",
            "https://vault.example.com/#x",
            "https://",
        ] {
            assert_eq!(server_url(bad), None, "{bad}");
        }
    }

    fn bearer_with(claims: &str) -> String {
        format!("header.{}.signature", URL_SAFE_NO_PAD.encode(claims))
    }

    #[test]
    fn a_bearer_names_its_organization() {
        let org = "0F8C2A1E-6B1D-4A6E-9F3C-1D2E3F4A5B6C";
        assert_eq!(
            organization_of(&bearer_with(&format!(
                r#"{{"organization":"{org}","exp":1}}"#
            )))
            .as_deref(),
            Some("0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c")
        );
        for bad in [
            bearer_with(r#"{"exp":1}"#),
            bearer_with(r#"{"organization":"../admin"}"#),
            bearer_with(r#"{"organization":7}"#),
            bearer_with("not json"),
            "one-part".to_string(),
            "a.!!!.c".to_string(),
            String::new(),
        ] {
            assert_eq!(organization_of(&bad), None, "{bad}");
        }
    }

    #[tokio::test]
    async fn only_a_uuid_reaches_a_path() {
        // Never dialed: the id is refused first.
        let endpoints = Endpoints::server("http://127.0.0.1:9");
        let bearer = Secret::new("b");
        for bad in [
            "",
            "abc",
            "../secrets",
            "0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c/x",
        ] {
            assert_eq!(
                secret_value(&endpoints, &bearer, bad).await.err(),
                Some(BwError::NotFound),
                "{bad}"
            );
            assert_eq!(
                project_secrets(&endpoints, &bearer, bad).await.err(),
                Some(BwError::NotFound)
            );
            assert_eq!(
                projects(&endpoints, &bearer, bad).await.err(),
                Some(BwError::NotFound)
            );
            assert_eq!(
                secrets(&endpoints, &bearer, bad).await.err(),
                Some(BwError::NotFound)
            );
        }
    }

    /// A stub API whose one secret answers with `body`, whole or in pieces.
    async fn api_answering(body: String, streamed: bool) -> Endpoints {
        use axum::body::Body;
        use axum::http::{header, Response};
        let app = axum::Router::new().route(
            "/api/secrets/{id}",
            axum::routing::get(move || {
                let body = body.clone();
                async move {
                    let answer =
                        Response::builder().header(header::CONTENT_TYPE, "application/json");
                    if streamed {
                        // No Content-Length: the size shows only as it arrives.
                        let pieces: Vec<Result<Vec<u8>, std::io::Error>> = body
                            .into_bytes()
                            .chunks(64 * 1024)
                            .map(|piece| Ok(piece.to_vec()))
                            .collect();
                        answer.body(Body::from_stream(futures_util::stream::iter(pieces)))
                    } else {
                        answer.body(Body::from(body))
                    }
                    .expect("an answer")
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("address"));
        tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        Endpoints::server(&base)
    }

    #[tokio::test]
    async fn an_answer_longer_than_its_cap_is_not_read() {
        let bearer = Secret::new("b");
        let id = "0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c";
        let answer = |len: usize| format!(r#"{{"value":"{}"}}"#, "a".repeat(len));
        for streamed in [false, true] {
            // Inside the cap, it is read whole.
            let endpoints = api_answering(answer(SMALL_ANSWER / 2), streamed).await;
            assert_eq!(
                secret_value(&endpoints, &bearer, id)
                    .await
                    .map(|value| value.len()),
                Ok(SMALL_ANSWER / 2),
                "streamed: {streamed}"
            );
            // Past it, by its declared length or as it arrives, it is refused.
            let endpoints = api_answering(answer(SMALL_ANSWER + 1), streamed).await;
            assert_eq!(
                secret_value(&endpoints, &bearer, id).await.err(),
                Some(BwError::Unavailable),
                "streamed: {streamed}"
            );
        }
    }
}

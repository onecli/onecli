//! Tests of the Bitwarden provider against a Bitwarden that runs in the
//! test: an HTTP server that signs a machine account in and serves sealed
//! projects and secrets the way Secrets Manager does.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicUsize, Ordering};

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Form, Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::json;

use super::*;
use crate::bitwarden_crypto::testing::token_text;

const CLIENT_ID: &str = "0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c";
const ORG_ID: &str = "11111111-2222-4333-8444-555555555555";
const PROJECT: &str = "aaaaaaaa-0000-4000-8000-000000000001";
const SECRET: &str = "bbbbbbbb-0000-4000-8000-000000000001";
const SEALED_ODDLY: &str = "bbbbbbbb-0000-4000-8000-000000000002";
/// A secret of a project the machine account cannot read, and one of none.
const SHARED: &str = "bbbbbbbb-0000-4000-8000-000000000004";
const LOOSE: &str = "bbbbbbbb-0000-4000-8000-000000000005";
const MISSING: &str = "bbbbbbbb-0000-4000-8000-00000000dead";
/// The seed byte of the token the stub knows.
const SEED: u8 = 7;

// ── A Bitwarden in the test ─────────────────────────────────────────────

struct Stub {
    /// The organization key every name and value is sealed under.
    organization: Key,
    /// What the identity server answers a sign-in with. 200 signs in.
    sign_in_status: AtomicU16,
    /// The lifetime a sign-in names, in seconds.
    lifetime: AtomicUsize,
    sign_ins: AtomicUsize,
    /// The API knows only bearers numbered from here up.
    oldest_bearer: AtomicUsize,
    api_calls: AtomicUsize,
    /// What the list of every secret answers with. 200 lists them.
    secrets_status: AtomicU16,
    /// Whether some secrets are shared with the machine account directly.
    shares: AtomicBool,
}

impl Stub {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            organization: Key::of(9),
            sign_in_status: AtomicU16::new(200),
            lifetime: AtomicUsize::new(3600),
            sign_ins: AtomicUsize::new(0),
            oldest_bearer: AtomicUsize::new(0),
            api_calls: AtomicUsize::new(0),
            secrets_status: AtomicU16::new(200),
            shares: AtomicBool::new(false),
        })
    }

    fn sign_ins(&self) -> usize {
        self.sign_ins.load(Ordering::SeqCst)
    }

    fn api_calls(&self) -> usize {
        self.api_calls.load(Ordering::SeqCst)
    }

    /// Forget every bearer handed out so far.
    fn forget_bearers(&self) {
        self.oldest_bearer.store(self.sign_ins(), Ordering::SeqCst);
    }

    /// Whether `headers` carry a bearer the API still knows.
    fn knows(&self, headers: &HeaderMap) -> bool {
        self.api_calls.fetch_add(1, Ordering::SeqCst);
        headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .and_then(|bearer| bearer.rsplit('.').next())
            .and_then(|n| n.parse::<usize>().ok())
            .is_some_and(|n| n >= self.oldest_bearer.load(Ordering::SeqCst))
    }
}

async fn connect_token(
    State(stub): State<Arc<Stub>>,
    Form(form): Form<HashMap<String, String>>,
) -> (StatusCode, Json<serde_json::Value>) {
    let number = stub.sign_ins.fetch_add(1, Ordering::SeqCst);
    let status = stub.sign_in_status.load(Ordering::SeqCst);
    if status != 200 {
        let status = StatusCode::from_u16(status).expect("a status");
        return (status, Json(json!({ "error": "invalid_client" })));
    }
    let field = |name: &str| form.get(name).map(String::as_str);
    let known = field("client_id") == Some(CLIENT_ID)
        && field("client_secret") == Some("TestClientSecret0123456789")
        && field("scope") == Some("api.secrets")
        && field("grant_type") == Some("client_credentials");
    if !known {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid_client" })),
        );
    }
    let claims = URL_SAFE_NO_PAD.encode(format!(r#"{{"organization":"{ORG_ID}"}}"#));
    // The payload is sealed for the token the stub issued, whatever seed
    // the caller holds.
    let issued = AccessToken::parse(&token_text(CLIENT_ID, SEED)).expect("a token");
    (
        StatusCode::OK,
        Json(json!({
            "access_token": format!("header.{claims}.{number}"),
            "expires_in": stub.lifetime.load(Ordering::SeqCst),
            "token_type": "Bearer",
            "encrypted_payload": issued.payload_for(&stub.organization),
        })),
    )
}

async fn list_projects(
    State(stub): State<Arc<Stub>>,
    Path(organization): Path<String>,
    headers: HeaderMap,
) -> (StatusCode, Json<serde_json::Value>) {
    if !stub.knows(&headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({})));
    }
    if organization != ORG_ID {
        return (StatusCode::NOT_FOUND, Json(json!({})));
    }
    let seal = |name: &str| stub.organization.seal(name.as_bytes());
    (
        StatusCode::OK,
        Json(json!({ "object": "list", "data": [
            { "id": PROJECT, "name": seal("Production"), "organizationId": ORG_ID },
            // A name sealed under another key, and an id that is no UUID.
            { "id": "aaaaaaaa-0000-4000-8000-000000000002", "name": Key::of(1).seal(b"Other") },
            { "id": "not-an-id", "name": seal("Odd") },
        ]})),
    )
}

async fn list_project_secrets(
    State(stub): State<Arc<Stub>>,
    Path(project): Path<String>,
    headers: HeaderMap,
) -> (StatusCode, Json<serde_json::Value>) {
    if !stub.knows(&headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({})));
    }
    if project != PROJECT {
        return (StatusCode::NOT_FOUND, Json(json!({})));
    }
    let seal = |name: &str| stub.organization.seal(name.as_bytes());
    (
        StatusCode::OK,
        Json(json!({ "object": "SecretsWithProjectsList", "secrets": [
            { "id": SECRET.to_uppercase(), "key": seal("OPENAI_API_KEY"), "read": true },
            { "id": SEALED_ODDLY, "key": seal("ODD_VALUE") },
            { "id": "bbbbbbbb-0000-4000-8000-000000000003", "key": "7.Zm9v" },
        ], "projects": [] })),
    )
}

async fn list_secrets(
    State(stub): State<Arc<Stub>>,
    Path(organization): Path<String>,
    headers: HeaderMap,
) -> (StatusCode, Json<serde_json::Value>) {
    if !stub.knows(&headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({})));
    }
    let status = stub.secrets_status.load(Ordering::SeqCst);
    if organization != ORG_ID || status != 200 {
        let status = StatusCode::from_u16(status).expect("a status");
        return (status, Json(json!({})));
    }
    let seal = |name: &str| stub.organization.seal(name.as_bytes());
    let mut secrets = vec![json!({
        "id": SECRET, "key": seal("OPENAI_API_KEY"), "projects": [{ "id": PROJECT.to_uppercase() }],
    })];
    if stub.shares.load(Ordering::SeqCst) {
        secrets.extend([
            json!({ "id": SHARED, "key": seal("SENTRY_KEY"), "projects": [{ "id": MISSING }] }),
            json!({ "id": LOOSE, "key": seal("a lone key"), "projects": null }),
        ]);
    }
    (
        StatusCode::OK,
        Json(json!({ "object": "SecretsWithProjectsList", "secrets": secrets, "projects": [] })),
    )
}

async fn read_secret(
    State(stub): State<Arc<Stub>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> (StatusCode, Json<serde_json::Value>) {
    if !stub.knows(&headers) {
        return (StatusCode::UNAUTHORIZED, Json(json!({})));
    }
    let value = match id.as_str() {
        SECRET => stub.organization.seal(b"sk-live-value"),
        // A kind of sealing this client does not read.
        SEALED_ODDLY => "7.Zm9v".to_string(),
        _ => return (StatusCode::NOT_FOUND, Json(json!({}))),
    };
    (
        StatusCode::OK,
        Json(json!({ "id": id, "key": stub.organization.seal(b"name"), "value": value })),
    )
}

/// Start the stub. Answers its base address, as `BITWARDEN_SERVER_URL`
/// would name it.
async fn serve(stub: &Arc<Stub>) -> String {
    let app = Router::new()
        .route("/identity/connect/token", post(connect_token))
        .route("/api/organizations/{id}/projects", get(list_projects))
        .route("/api/organizations/{id}/secrets", get(list_secrets))
        .route("/api/projects/{id}/secrets", get(list_project_secrets))
        .route("/api/secrets/{id}", get(read_secret))
        .with_state(Arc::clone(stub));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("address"));
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });
    base
}

fn token() -> AccessToken {
    AccessToken::parse(&token_text(CLIENT_ID, SEED)).expect("a token")
}

/// A session against the stub at `base`, not yet signed in.
fn session(base: &str) -> BwSession {
    BwSession::new(token(), Endpoints::server(base), None)
}

// ── References, parameters and stored data ──────────────────────────────

#[test]
fn a_reference_is_one_lowercase_uuid() {
    let parsed = parse_ref(&format!("bw://{SECRET}")).expect("a reference");
    assert_eq!(secret_id(&parsed), SECRET);
    for bad in [
        format!("bw://{}", SECRET.to_uppercase()),
        format!("bw://{SECRET}/password"),
        format!("bw://{SECRET}/"),
        format!("op://{SECRET}"),
        "bw://".to_string(),
        "bw://../x".to_string(),
    ] {
        assert_eq!(parse_ref(&bad), Err(InvalidRef), "{bad}");
    }
}

#[test]
fn connect_params_take_the_token_and_nothing_else() {
    assert!(ConnectParams::deserialize(&json!({ "accessToken": "0.x" })).is_ok());
    for bad in [
        json!({}),
        json!({ "access_token": "0.x" }),
        json!({ "pairingCode": "x" }),
        json!({ "accessToken": "0.x", "region": "eu" }),
        json!({ "accessToken": 1 }),
    ] {
        assert!(ConnectParams::deserialize(&bad).is_err(), "{bad}");
    }
}

#[test]
fn a_connection_stores_its_token_and_region_only() {
    let stored = serde_json::to_value(BitwardenConnection {
        encrypted_access_token: "v2:sealed".into(),
        region: Some(Region::Eu),
    })
    .unwrap();
    assert_eq!(
        stored,
        json!({ "encrypted_access_token": "v2:sealed", "region": "eu" })
    );
    let read: BitwardenConnection = serde_json::from_value(stored).unwrap();
    assert_eq!(read.region, Some(Region::Eu));
    // A connection to the operator's own server names no region.
    let own: BitwardenConnection =
        serde_json::from_value(json!({ "encrypted_access_token": "x", "region": null })).unwrap();
    assert_eq!(own.region, None);
    // A row from the Agent Access pairing holds no access token.
    assert!(
        serde_json::from_value::<BitwardenConnection>(json!({ "encrypted": "v2:pairing" }))
            .is_err()
    );
}

#[test]
fn the_setting_names_the_cloud_or_one_server() {
    for unset in [None, Some(""), Some("  ")] {
        let cloud = BitwardenConfig::from_setting(unset).expect("the cloud");
        assert_eq!(cloud.endpoints(None), None);
        assert_eq!(
            cloud.endpoints(Some(Region::Eu)),
            Some(Endpoints::cloud(Region::Eu))
        );
    }
    let own = BitwardenConfig::from_setting(Some("https://vault.example.com/")).expect("a server");
    let server = Endpoints::server("https://vault.example.com");
    // The operator's server wins over a region a row still names.
    assert_eq!(own.endpoints(None), Some(server.clone()));
    assert_eq!(own.endpoints(Some(Region::Us)), Some(server));
    // A bad address stops the gateway. It never falls back to the cloud.
    for bad in ["vault.example.com", "http://vault.example.com", "ftp://x"] {
        assert!(BitwardenConfig::from_setting(Some(bad)).is_err(), "{bad}");
    }
}

#[test]
fn a_parent_is_the_top_a_project_or_what_is_shared() {
    assert_eq!(Parent::of(None), Ok(Parent::Top));
    assert_eq!(Parent::of(Some(SHARED_ID)), Ok(Parent::Shared));
    assert_eq!(Parent::of(Some(PROJECT)), Ok(Parent::Project(PROJECT)));
    for bad in ["", "p1", "../secrets", &format!("{PROJECT}/{SECRET}")] {
        assert_eq!(Parent::of(Some(bad)), Err(SourceError::NotFound), "{bad}");
    }
}

#[test]
fn errors_map_by_where_they_happen() {
    // A limited rate or an outage never reads as a refused token.
    assert_eq!(token_error(BwError::Refused), SourceError::Rejected);
    assert_eq!(
        problem_of(token_error(BwError::RateLimited)),
        Problem::Unavailable
    );
    assert_eq!(problem_of(token_error(BwError::Refused)), Problem::Rejected);
    // A read never reads as a refused token either.
    assert_eq!(read_error(BwError::NotFound), SourceError::NotFound);
    assert_eq!(read_error(BwError::SignedOut), SourceError::Unavailable);
    assert_eq!(read_error(BwError::Refused), SourceError::Unavailable);
    for map in [token_error, read_error] {
        assert_eq!(map(BwError::RateLimited), SourceError::RateLimited);
        assert_eq!(map(BwError::Unavailable), SourceError::Unavailable);
    }
}

#[test]
fn a_level_is_shown_by_name() {
    let entries = [
        folder("3", "staging"),
        folder("2", "Production"),
        folder("1", "alpha"),
        folder("0", "Alpha"),
    ];
    let ids: Vec<_> = by_name(entries.into_iter())
        .into_iter()
        .map(|e| e.id)
        .collect();
    assert_eq!(
        ids,
        ["0", "1", "2", "3"],
        "any case, and the same name by id"
    );
}

// ── A session against the stub ──────────────────────────────────────────

#[tokio::test]
async fn a_session_signs_in_once_and_opens_names_and_values() {
    let stub = Stub::new();
    let session = session(&serve(&stub).await);

    let projects = session.list(Parent::Top).await.expect("projects");
    assert_eq!(
        projects,
        [folder(PROJECT, "Production")],
        "a project with an unreadable name or id is left out"
    );

    let secrets = session
        .list(Parent::Project(PROJECT))
        .await
        .expect("secrets");
    assert_eq!(
        secrets
            .iter()
            .map(|s| (s.name.as_str(), s.source_ref.as_deref()))
            .collect::<Vec<_>>(),
        [
            // By name, not in Bitwarden's order.
            ("ODD_VALUE", Some(format!("bw://{SEALED_ODDLY}").as_str())),
            // The id is lowercased into the reference a key stores.
            ("OPENAI_API_KEY", Some(format!("bw://{SECRET}").as_str())),
        ],
        "a secret with an unreadable name is left out"
    );
    assert!(secrets.iter().all(|s| s.kind == EntryKind::Field));

    assert_eq!(session.value(SECRET).await.expect("value"), "sk-live-value");
    assert_eq!(stub.sign_ins(), 1, "one sign-in serves every call");
    assert_eq!(stub.api_calls(), 4);
}

#[tokio::test]
async fn secrets_shared_directly_have_a_folder_of_their_own() {
    let stub = Stub::new();
    let session = session(&serve(&stub).await);
    let names = |entries: Vec<SourceEntry>| -> Vec<String> {
        entries.into_iter().map(|entry| entry.name).collect()
    };

    // Every readable secret is in a readable project: no folder.
    let top = session.list(Parent::Top).await.expect("the top");
    assert_eq!(names(top), ["Production"]);

    stub.shares.store(true, Ordering::SeqCst);
    let top = session.list(Parent::Top).await.expect("the top");
    assert_eq!(names(top), ["Production", SHARED_NAME], "last");
    let shared = session.list(Parent::Shared).await.expect("the shared ones");
    assert!(shared.iter().all(|s| s.kind == EntryKind::Field));
    assert_eq!(
        shared[0].source_ref.as_deref(),
        Some(format!("bw://{LOOSE}").as_str())
    );
    assert_eq!(names(shared), ["a lone key", "SENTRY_KEY"]);

    // That list failing hides the folder, never the projects.
    stub.secrets_status.store(500, Ordering::SeqCst);
    let top = session.list(Parent::Top).await.expect("the top");
    assert_eq!(names(top), ["Production"]);
    assert_eq!(
        session.list(Parent::Shared).await.err(),
        Some(SourceError::Unavailable)
    );
}

#[tokio::test]
async fn what_cannot_be_read_is_not_found() {
    let stub = Stub::new();
    let session = session(&serve(&stub).await);
    for id in [MISSING, SEALED_ODDLY] {
        assert_eq!(session.value(id).await.err(), Some(SourceError::NotFound));
    }
    assert_eq!(
        session.list(Parent::Project(MISSING)).await.err(),
        Some(SourceError::NotFound)
    );
    // What is not an id never reaches Bitwarden.
    let asked = stub.api_calls();
    assert_eq!(
        session.value("../projects").await.err(),
        Some(SourceError::NotFound)
    );
    assert_eq!(stub.api_calls(), asked);
}

#[tokio::test]
async fn a_bearer_the_api_forgot_is_replaced_once() {
    let stub = Stub::new();
    let session = session(&serve(&stub).await);
    assert!(session.value(SECRET).await.is_ok());
    assert_eq!(stub.sign_ins(), 1);

    stub.forget_bearers();
    assert_eq!(session.value(SECRET).await.expect("value"), "sk-live-value");
    assert_eq!(stub.sign_ins(), 2, "one new sign-in");
    assert!(session.value(SECRET).await.is_ok());
    assert_eq!(stub.sign_ins(), 2, "and it is kept");

    // An API that refuses even a fresh bearer is out of order, not a
    // refused token, and is not asked a third time.
    stub.oldest_bearer.store(usize::MAX, Ordering::SeqCst);
    let asked = stub.api_calls();
    assert_eq!(
        session.value(SECRET).await.err(),
        Some(SourceError::Unavailable)
    );
    assert_eq!(stub.sign_ins(), 3);
    assert_eq!(stub.api_calls(), asked + 2);
}

#[tokio::test]
async fn a_sign_in_with_no_time_left_is_not_reused() {
    let stub = Stub::new();
    stub.lifetime.store(0, Ordering::SeqCst);
    let session = session(&serve(&stub).await);
    assert!(session.value(SECRET).await.is_ok());
    assert!(session.value(SECRET).await.is_ok());
    assert_eq!(stub.sign_ins(), 2);
}

#[tokio::test]
async fn a_sign_in_that_names_an_endless_lifetime_is_still_used() {
    let stub = Stub::new();
    stub.lifetime.store(usize::MAX, Ordering::SeqCst);
    let session = session(&serve(&stub).await);
    assert!(session.value(SECRET).await.is_ok());
    assert!(session.value(SECRET).await.is_ok());
    assert_eq!(stub.sign_ins(), 1);
}

#[tokio::test]
async fn a_burst_of_first_calls_signs_in_once() {
    let stub = Stub::new();
    let session = session(&serve(&stub).await);
    let answers = futures_util::future::join_all((0..8).map(|_| session.value(SECRET))).await;
    assert!(answers.iter().all(Result::is_ok));
    assert_eq!(stub.sign_ins(), 1);
}

#[tokio::test]
async fn a_burst_behind_a_failed_sign_in_asks_once_and_rests() {
    let stub = Stub::new();
    let session = session(&serve(&stub).await);
    stub.sign_in_status.store(429, Ordering::SeqCst);
    let answers = futures_util::future::join_all((0..8).map(|_| session.value(SECRET))).await;
    assert!(answers
        .iter()
        .all(|answer| answer.as_ref().err() == Some(&SourceError::RateLimited)));
    assert_eq!(stub.sign_ins(), 1, "the reads behind it take its answer");

    // Bitwarden takes sign-ins again, and the session still rests.
    stub.sign_in_status.store(200, Ordering::SeqCst);
    assert_eq!(
        session.value(SECRET).await.err(),
        Some(SourceError::RateLimited)
    );
    assert_eq!(stub.sign_ins(), 1);

    // After the rest it signs in again.
    tokio::time::pause();
    tokio::time::advance(SIGN_IN_REST + Duration::from_secs(1)).await;
    tokio::time::resume();
    assert!(session.value(SECRET).await.is_ok());
    assert_eq!(stub.sign_ins(), 2);
}

#[tokio::test]
async fn a_refused_token_is_rejected_and_an_outage_is_not() {
    let stub = Stub::new();
    let base = serve(&stub).await;
    for (status, error) in [
        (400, SourceError::Rejected),
        (401, SourceError::Rejected),
        // Not the identity server's answer: something in front refused us.
        (403, SourceError::Unavailable),
        (429, SourceError::RateLimited),
        (500, SourceError::Unavailable),
        (302, SourceError::Unavailable),
    ] {
        stub.sign_in_status.store(status, Ordering::SeqCst);
        assert_eq!(
            session(&base).value(SECRET).await.err(),
            Some(error),
            "{status}"
        );
    }
    assert_eq!(stub.api_calls(), 0, "nothing is read without a sign-in");

    // A server that is not there at all.
    assert_eq!(
        session("http://127.0.0.1:9").value(SECRET).await.err(),
        Some(SourceError::Unavailable)
    );
}

#[tokio::test]
async fn a_token_with_the_wrong_seed_is_rejected() {
    let stub = Stub::new();
    let base = serve(&stub).await;
    // The right client id and secret, so Bitwarden signs it in, but a
    // seed that does not open the organization key.
    let wrong = AccessToken::parse(&token_text(CLIENT_ID, SEED + 1)).expect("a token");
    let session = BwSession::new(wrong, Endpoints::server(&base), None);
    assert_eq!(
        session.value(SECRET).await.err(),
        Some(SourceError::Rejected)
    );
    assert_eq!(stub.api_calls(), 0);
}

// ── Finding where a token signs in ──────────────────────────────────────

#[tokio::test]
async fn a_token_is_tried_at_each_home_until_one_accepts_it() {
    let refusing = Stub::new();
    refusing.sign_in_status.store(400, Ordering::SeqCst);
    let accepting = Stub::new();
    let homes = || async {
        [
            (Some(Region::Us), Endpoints::server(&serve(&refusing).await)),
            (
                Some(Region::Eu),
                Endpoints::server(&serve(&accepting).await),
            ),
        ]
    };

    let (region, _, _) = first_home(homes().await, &token()).await.expect("a home");
    assert_eq!(region, Some(Region::Eu));
    assert_eq!((refusing.sign_ins(), accepting.sign_ins()), (1, 1));

    // Refused everywhere: rejected.
    accepting.sign_in_status.store(400, Ordering::SeqCst);
    assert_eq!(
        first_home(homes().await, &token()).await.err(),
        Some(SourceError::Rejected)
    );

    // A limited rate or an outage at the first ends the search: it says
    // nothing about the token, and the next home must not be taken for it.
    accepting.sign_in_status.store(200, Ordering::SeqCst);
    for (status, error) in [
        (429, SourceError::RateLimited),
        (503, SourceError::Unavailable),
    ] {
        refusing.sign_in_status.store(status, Ordering::SeqCst);
        let before = accepting.sign_ins();
        assert_eq!(first_home(homes().await, &token()).await.err(), Some(error));
        assert_eq!(accepting.sign_ins(), before);
    }
}

#[test]
fn the_cloud_is_searched_in_both_regions_and_a_server_alone() {
    let cloud = BitwardenConfig::default().homes();
    assert_eq!(
        cloud,
        [
            (Some(Region::Us), Endpoints::cloud(Region::Us)),
            (Some(Region::Eu), Endpoints::cloud(Region::Eu)),
        ]
    );
    let own = BitwardenConfig::from_setting(Some("https://vault.example.com"))
        .expect("a server")
        .homes();
    assert_eq!(
        own,
        [(None, Endpoints::server("https://vault.example.com"))]
    );
}

// ── The provider, over a real Postgres ──────────────────────────────────
//
// Two providers over one database stand in for two gateway instances, both
// pointed at the stub the way `BITWARDEN_SERVER_URL` points a gateway at a
// self-hosted Bitwarden.

use crate::test_support::{seed_workspace, test_crypto, test_pool};
use crate::ExternalSourceService;

fn provider(base: &str, pool: &PgPool, crypto: &Arc<CryptoService>) -> BitwardenSourceProvider {
    BitwardenSourceProvider::new(
        BitwardenConfig::from_setting(Some(base)).expect("the stub's address"),
        pool.clone(),
        Arc::clone(crypto),
    )
}

fn connect_body() -> serde_json::Value {
    json!({ "accessToken": token_text(CLIENT_ID, SEED) })
}

#[tokio::test]
async fn connecting_seals_the_token_and_every_instance_reads_through_it() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let vault = seed_workspace(&pool, "vbw1").await;
    let crypto = test_crypto();
    let stub = Stub::new();
    let base = serve(&stub).await;
    let a = provider(&base, &pool, &crypto);
    let b = provider(&base, &pool, &crypto);
    let reference = parse_ref(&format!("bw://{SECRET}")).expect("a reference");

    assert_eq!(
        a.connect(&vault, &connect_body()).await,
        Ok(Connected { name: None })
    );
    let row = db::find_external_source(&pool, &vault, PROVIDER)
        .await
        .expect("read")
        .expect("a row");
    let data = row.connection_data.expect("connection data");
    let stored = data.to_string();
    assert!(
        !stored.contains("TestClientSecret") && !stored.contains(CLIENT_ID),
        "the token is stored sealed"
    );
    assert_eq!(data["region"], serde_json::Value::Null);

    // The instance that connected reads with the sign-in it made.
    assert_eq!(
        a.resolve(&vault, &reference).await.expect("value"),
        "sk-live-value"
    );
    assert_eq!(stub.sign_ins(), 1);
    assert_eq!(a.status(&vault).await, SourceStatus::CONNECTED);

    // Another instance opens the row and signs in for itself.
    assert_eq!(
        b.resolve(&vault, &reference).await.expect("value"),
        "sk-live-value"
    );
    assert_eq!(stub.sign_ins(), 2);
    let top = b.entries(&vault, None).await.expect("projects");
    assert_eq!(top[0].name, "Production");
    let inside = b.entries(&vault, Some(PROJECT)).await.expect("secrets");
    let named = inside
        .iter()
        .find(|entry| entry.name == "OPENAI_API_KEY")
        .expect("the secret");
    assert_eq!(named.source_ref.as_deref(), Some(reference.as_str()));
}

#[tokio::test]
async fn a_token_sealed_under_a_new_key_needs_no_new_sign_in() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let vault = seed_workspace(&pool, "vbw6").await;
    let crypto = test_crypto();
    let stub = Stub::new();
    let a = provider(&serve(&stub).await, &pool, &crypto);
    let reference = parse_ref(&format!("bw://{SECRET}")).expect("a reference");
    a.connect(&vault, &connect_body()).await.expect("connect");
    let before = a.session(&vault).await.expect("load").expect("a session");

    // What the re-encrypt pass does: the same token, sealed anew.
    let row = db::find_external_source(&pool, &vault, PROVIDER)
        .await
        .expect("read")
        .expect("a row");
    let owner = owners::EXTERNAL_SOURCE_BITWARDEN_TOKEN.owner(&row.organization_id, &row.id);
    let mut data = row.connection_data.expect("connection data");
    let sealed = crypto
        .encrypt(&token_text(CLIENT_ID, SEED), &owner)
        .await
        .expect("encrypt");
    assert_ne!(data["encrypted_access_token"], sealed.as_str());
    data["encrypted_access_token"] = sealed.into();
    db::upsert_external_source(&pool, &row.id, &vault, PROVIDER, "paired", Some(&data))
        .await
        .expect("upsert");

    assert!(a.resolve(&vault, &reference).await.is_ok());
    let after = a.session(&vault).await.expect("load").expect("a session");
    assert!(Arc::ptr_eq(&before, &after));
    assert_eq!(stub.sign_ins(), 1);
}

#[tokio::test]
async fn a_refused_token_stores_nothing_and_leaves_a_connection_as_it_was() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let vault = seed_workspace(&pool, "vbw2").await;
    let crypto = test_crypto();
    let stub = Stub::new();
    let base = serve(&stub).await;
    let a = provider(&base, &pool, &crypto);
    let generation = || async {
        db::find_external_source_generation(&pool, &vault, PROVIDER)
            .await
            .expect("read")
    };

    // Text that is not a token is refused without a call.
    for bad in [
        json!({ "accessToken": "not-a-token" }),
        json!({ "accessToken": "" }),
    ] {
        assert_eq!(a.connect(&vault, &bad).await, Err(SourceError::Rejected));
    }
    assert_eq!(
        a.connect(&vault, &json!({ "pairingCode": "x" })).await,
        Err(SourceError::InvalidParams)
    );
    assert_eq!(stub.sign_ins(), 0);
    // A token Bitwarden does not know.
    let unknown = json!({ "accessToken": token_text(ORG_ID, SEED) });
    assert_eq!(
        a.connect(&vault, &unknown).await,
        Err(SourceError::Rejected)
    );
    assert_eq!(generation().await, None, "nothing was stored");

    a.connect(&vault, &connect_body()).await.expect("connect");
    let connected = generation().await;
    assert!(connected.is_some());
    assert_eq!(
        a.connect(&vault, &unknown).await,
        Err(SourceError::Rejected)
    );
    // An outage while connecting is not a refusal, and stores nothing.
    stub.sign_in_status.store(503, Ordering::SeqCst);
    assert_eq!(
        a.connect(&vault, &connect_body()).await,
        Err(SourceError::Unavailable)
    );
    assert_eq!(generation().await, connected, "the row is untouched");
}

#[tokio::test]
async fn a_disconnect_on_another_instance_drops_the_session() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let vault = seed_workspace(&pool, "vbw3").await;
    let crypto = test_crypto();
    let stub = Stub::new();
    let base = serve(&stub).await;
    let a = Arc::new(provider(&base, &pool, &crypto));
    let b = provider(&base, &pool, &crypto);
    let service_a = ExternalSourceService::new(vec![a.clone()], pool.clone());
    let reference = parse_ref(&format!("bw://{SECRET}")).expect("a reference");

    a.connect(&vault, &connect_body()).await.expect("connect");
    assert!(b.resolve(&vault, &reference).await.is_ok());

    assert_eq!(service_a.disconnect(&vault, PROVIDER).await, Ok(true));
    assert_eq!(
        b.resolve(&vault, &reference).await.err(),
        Some(SourceError::NotConnected)
    );
    assert!(
        !b.sessions.holds(&vault),
        "the revoked token must not stay on B"
    );
    assert_eq!(
        b.status(&vault).await,
        SourceStatus::with_problem(Problem::NotConnected)
    );
}

#[tokio::test]
async fn a_connection_from_the_agent_access_pairing_asks_to_be_connected_again() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let vault = seed_workspace(&pool, "vbw4").await;
    let crypto = test_crypto();
    let stub = Stub::new();
    let a = provider(&serve(&stub).await, &pool, &crypto);
    let reference = parse_ref(&format!("bw://{SECRET}")).expect("a reference");

    // The row as the pairing left it.
    let (_, row_id) = db::find_external_source_owner(&pool, &vault, PROVIDER)
        .await
        .expect("owner")
        .expect("vault");
    let pairing = json!({ "encrypted": "v2:pairing" });
    db::upsert_external_source(&pool, &row_id, &vault, PROVIDER, "paired", Some(&pairing))
        .await
        .expect("upsert");

    assert_eq!(
        a.status(&vault).await,
        SourceStatus::with_problem(Problem::Rejected)
    );
    assert_eq!(
        a.resolve(&vault, &reference).await.err(),
        Some(SourceError::Rejected)
    );
    assert_eq!(stub.sign_ins(), 0, "nothing is sent for it");

    // Connecting again takes the row over and it works.
    a.connect(&vault, &connect_body()).await.expect("connect");
    assert_eq!(a.status(&vault).await, SourceStatus::CONNECTED);
    assert!(a.resolve(&vault, &reference).await.is_ok());
}

#[tokio::test]
async fn a_status_rests_on_a_failure_and_recovers() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let vault = seed_workspace(&pool, "vbw5").await;
    let crypto = test_crypto();
    let stub = Stub::new();
    let base = serve(&stub).await;
    let a = provider(&base, &pool, &crypto);
    let b = provider(&base, &pool, &crypto);
    a.connect(&vault, &connect_body()).await.expect("connect");

    // The token was revoked in Bitwarden: the next sign-in is refused.
    stub.sign_in_status.store(400, Ordering::SeqCst);
    assert_eq!(
        b.status(&vault).await,
        SourceStatus::with_problem(Problem::Rejected)
    );
    // It rests: the next status does not ask again.
    let asked = stub.sign_ins();
    assert_eq!(
        b.status(&vault).await,
        SourceStatus::with_problem(Problem::Rejected)
    );
    assert_eq!(stub.sign_ins(), asked);
    // The instance that still holds a bearer keeps working until it ends.
    assert_eq!(a.status(&vault).await, SourceStatus::CONNECTED);
}

//! The sources door driven whole: real HTTP requests through the door's own
//! router, the shared secret checked by its real extractor, and the vault
//! fence read from a real database where a test needs one.
//!
//! Nothing here reaches a provider: every scene either stops at the door
//! (no secret, a bad body, an unknown provider, a vault of another
//! organization) or asks about a vault with no connection, which the
//! gateway answers from the database alone.

use std::sync::{Arc, Once};

use axum::body::Body;
use axum::http::{Request, StatusCode};
use tower::ServiceExt;

use proxy::test_support as fixtures;

use crate::{build_http_client, build_ws_tls_config, GatewayState};

/// Longer than the door's minimum.
pub(crate) const SECRET: &str = "a-test-secret-for-the-internal-door-0123456789";

/// The door reads its secret once per process.
pub(crate) fn install_secret() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| std::env::set_var("GATEWAY_INTERNAL_SECRET", SECRET));
}

pub(crate) async fn state(engine: context::PolicyEngine) -> GatewayState {
    ca::install_crypto_provider();
    // Its own folder: tests run side by side, and two that share one can read
    // a key and a certificate of different authorities.
    let data_dir = tempfile::tempdir().expect("a data dir");
    GatewayState {
        ca: Arc::new(
            ca::CertificateAuthority::load_or_generate(data_dir.path())
                .await
                .expect("a certificate authority"),
        ),
        http_client: build_http_client(false),
        http_client_no_verify: build_http_client(true),
        skip_verify_hosts: Arc::new(Vec::new()),
        ws_connector: tokio_rustls::TlsConnector::from(build_ws_tls_config(false)),
        ws_connector_no_verify: tokio_rustls::TlsConnector::from(build_ws_tls_config(true)),
        policy_engine: Arc::new(engine),
        cache: cache::in_memory(),
        approval_store: approval::in_memory(),
        flush_signal: cache::flush::none(),
    }
}

/// POST `body` to `/internal/sources/{call}`, with the secret when `secret`.
async fn post(
    state: &GatewayState,
    call: &str,
    body: &str,
    secret: bool,
) -> (StatusCode, serde_json::Value) {
    install_secret();
    let mut request = Request::post(format!("/internal/sources/{call}"))
        .header("content-type", "application/json");
    if secret {
        request = request.header(context::auth::INTERNAL_SECRET_HEADER, SECRET);
    }
    let response = super::routes()
        .with_state(state.clone())
        .oneshot(
            request
                .body(Body::from(body.to_string()))
                .expect("a request"),
        )
        .await
        .expect("an answer");
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
        .await
        .expect("a body");
    (status, serde_json::from_slice(&bytes).unwrap_or_default())
}

fn code(body: &serde_json::Value) -> Option<&str> {
    body["error"]["code"].as_str()
}

const CALLS: [&str; 5] = ["connect", "disconnect", "status", "entries", "check"];

/// A body each call accepts, for `organization`, `vault` and `provider`.
fn good_body(call: &str, organization: &str, vault: &str, provider: &str) -> String {
    let scope =
        format!(r#""organizationId":"{organization}","vaultId":"{vault}","provider":"{provider}""#);
    match call {
        "connect" => format!(r#"{{{scope},"params":{{"serviceAccountToken":"ops_x"}}}}"#),
        "check" => format!(r#"{{{scope},"ref":"op://v/i/f"}}"#),
        _ => format!("{{{scope}}}"),
    }
}

#[tokio::test]
async fn every_call_needs_the_secret() {
    let state = state(context::PolicyEngine::test_stub()).await;
    for call in CALLS {
        let (status, _) = post(
            &state,
            call,
            &good_body(call, "o", "v", "onepassword"),
            false,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{call}");
    }
}

#[tokio::test]
async fn a_body_out_of_shape_is_400_and_never_echoed() {
    let state = state(context::PolicyEngine::test_stub()).await;
    for call in CALLS {
        for bad in [
            "not json".to_string(),
            "{}".to_string(),
            // A field the call does not take.
            good_body(call, "o", "v", "onepassword").replacen(
                '{',
                r#"{"workspaceId":"echo-me","#,
                1,
            ),
            // An id that is not usable.
            good_body(call, "", "v", "onepassword"),
        ] {
            let (status, body) = post(&state, call, &bad, true).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{call} {bad}");
            assert_eq!(code(&body), Some("INVALID_BODY"), "{call} {bad}");
            assert!(!body.to_string().contains("echo-me"), "{call}");
        }
    }
    // Each call's own limits.
    for (call, bad) in [
        (
            "entries",
            r#"{"organizationId":"o","vaultId":"v","provider":"bitwarden","search":""}"#
                .to_string(),
        ),
        (
            "entries",
            format!(
                r#"{{"organizationId":"o","vaultId":"v","provider":"bitwarden","search":"{}"}}"#,
                "a".repeat(254)
            ),
        ),
        (
            "check",
            r#"{"organizationId":"o","vaultId":"v","provider":"onepassword","ref":""}"#.to_string(),
        ),
        (
            "connect",
            r#"{"organizationId":"o","vaultId":"v","provider":"onepassword"}"#.to_string(),
        ),
    ] {
        let (status, body) = post(&state, call, &bad, true).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{call} {bad}");
        assert_eq!(code(&body), Some("INVALID_BODY"));
    }
}

#[tokio::test]
async fn an_unknown_provider_is_422_before_the_vault_is_read() {
    // The pool is lazy and never connects: the provider is refused first.
    let state = state(context::PolicyEngine::test_stub()).await;
    for call in CALLS {
        let (status, body) =
            post(&state, call, &good_body(call, "o", "v", "hashicorp"), true).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{call}");
        assert_eq!(code(&body), Some("UNKNOWN_PROVIDER"), "{call}");
    }
}

// ── Over a real Postgres ────────────────────────────────────────────────

/// A state over the test database with one organization and one vault
/// under `prefix`, reset first. `None` when no test database is set.
async fn world(prefix: &str) -> Option<(GatewayState, sqlx::PgPool, String, String)> {
    let pool = fixtures::test_pool().await?;
    let (org, vault) = (format!("{prefix}org"), format!("{prefix}v"));
    let like = format!("{prefix}%");
    for sql in [
        "DELETE FROM external_sources WHERE vault_id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql)
            .bind(&like)
            .execute(&pool)
            .await
            .expect("reset");
    }
    fixtures::org(&pool, &org).await;
    fixtures::workspace(&pool, &vault, &org).await;
    let engine =
        context::PolicyEngine::test_with_pool(pool.clone(), std::time::Duration::from_secs(1));
    Some((state(engine).await, pool, org, vault))
}

/// A connection row for `vault`, as a connect writes it. Its content is
/// never read by these scenes.
async fn connection_row(pool: &sqlx::PgPool, vault: &str, provider: &str) {
    let (_, row_id) = db::find_external_source_owner(pool, vault, provider)
        .await
        .expect("owner")
        .expect("vault");
    db::upsert_external_source(pool, &row_id, vault, provider, "paired", None)
        .await
        .expect("a row");
}

#[tokio::test]
async fn a_vault_of_another_organization_is_404_and_untouched() {
    let Some((state, pool, _org, vault)) = world("srcdoor1").await else {
        return;
    };
    connection_row(&pool, &vault, "onepassword").await;
    for call in CALLS {
        let (status, body) = post(
            &state,
            call,
            &good_body(call, "srcdoor1-other", &vault, "onepassword"),
            true,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{call}");
        assert_eq!(code(&body), Some("NOT_FOUND"), "{call}");
    }
    // A vault that does not exist reads the same.
    let (status, _) = post(
        &state,
        "status",
        &good_body("status", "srcdoor1org", "nope", "onepassword"),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(
        db::find_external_source_generation(&pool, &vault, "onepassword")
            .await
            .expect("read")
            .is_some(),
        "the other organization's call removed nothing"
    );
}

/// The door's fence reads the vault with both ids in the query: a vault of
/// another organization, or none, is no vault.
#[tokio::test]
async fn the_fence_reads_the_vault_and_its_organization_together() {
    let Some((_state, pool, org, vault)) = world("srcdoor5").await else {
        return;
    };
    let found = |organization: String, vault: String| {
        let pool = pool.clone();
        async move {
            db::vault_in_organization(&pool, &organization, &vault)
                .await
                .expect("read")
        }
    };
    assert!(found(org.clone(), vault.clone()).await);
    assert!(!found("srcdoor5-other".into(), vault.clone()).await);
    assert!(!found(org, "srcdoor5-nope".into()).await);
}

#[tokio::test]
async fn disconnect_answers_whether_there_was_a_connection() {
    let Some((state, pool, org, vault)) = world("srcdoor2").await else {
        return;
    };
    connection_row(&pool, &vault, "bitwarden").await;
    let body = good_body("disconnect", &org, &vault, "bitwarden");
    let (status, answer) = post(&state, "disconnect", &body, true).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(answer, serde_json::json!({ "disconnected": true }));
    let (_, again) = post(&state, "disconnect", &body, true).await;
    assert_eq!(again, serde_json::json!({ "disconnected": false }));
}

#[tokio::test]
async fn a_vault_with_no_connection_answers_so_on_every_read() {
    let Some((state, _pool, org, vault)) = world("srcdoor3").await else {
        return;
    };
    let (status, answer) = post(
        &state,
        "status",
        &good_body("status", &org, &vault, "onepassword"),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        answer,
        serde_json::json!({ "connected": false, "problem": "not_connected" })
    );

    let (status, answer) = post(
        &state,
        "entries",
        &good_body("entries", &org, &vault, "onepassword"),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(code(&answer), Some("NOT_CONNECTED"));

    let (status, answer) = post(
        &state,
        "check",
        &good_body("check", &org, &vault, "onepassword"),
        true,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(answer, serde_json::json!({ "result": "not_connected" }));

    // A reference out of the provider's grammar is told apart first.
    let bad_ref = format!(
        r#"{{"organizationId":"{org}","vaultId":"{vault}","provider":"bitwarden","ref":"bw://../password"}}"#
    );
    let (_, answer) = post(&state, "check", &bad_ref, true).await;
    assert_eq!(answer, serde_json::json!({ "result": "invalid_ref" }));

    // Bitwarden finds by website only.
    let browse =
        format!(r#"{{"organizationId":"{org}","vaultId":"{vault}","provider":"bitwarden"}}"#);
    let (status, answer) = post(&state, "entries", &browse, true).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(code(&answer), Some("NOT_SUPPORTED"));
}

#[tokio::test]
async fn a_malformed_pairing_code_is_refused_and_writes_nothing() {
    let Some((state, pool, org, vault)) = world("srcdoor4").await else {
        return;
    };
    let body = format!(
        r#"{{"organizationId":"{org}","vaultId":"{vault}","provider":"bitwarden","params":{{"pairingCode":"not-a-code"}}}}"#
    );
    let (status, answer) = post(&state, "connect", &body, true).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(code(&answer), Some("CONNECTION_REJECTED"));
    assert!(!answer.to_string().contains("not-a-code"));
    assert!(
        db::find_external_source_generation(&pool, &vault, "bitwarden")
            .await
            .expect("read")
            .is_none()
    );

    // Parameters of another provider's shape are a bad body.
    let body = format!(
        r#"{{"organizationId":"{org}","vaultId":"{vault}","provider":"bitwarden","params":{{"serviceAccountToken":"x"}}}}"#
    );
    let (status, answer) = post(&state, "connect", &body, true).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(code(&answer), Some("INVALID_BODY"));
}

#[tokio::test]
async fn a_limited_rate_answers_429_in_fixed_words() {
    let response = super::source_failure(external_source::SourceError::RateLimited);
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    let bytes = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .expect("a body");
    let body: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
    assert_eq!(code(&body), Some("RATE_LIMITED"));
}

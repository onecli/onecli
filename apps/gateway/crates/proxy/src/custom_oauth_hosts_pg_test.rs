//! Which custom OAuth app connections a CONNECT reaches, against REAL
//! PostgreSQL: a connection is found by the hosts its metadata declares,
//! through the session's selection, so one the session's rules do not pick
//! is never reached, and a host no connection declares reaches none.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy custom_oauth_hosts_pg

use sqlx::PgPool;

use crate::connect::PolicyEngineExt;
use crate::test_support::{
    self, engine_with_pepper, lists, org, reset_sessions, session_row, session_token, tag_of,
    test_pool, vault_profile, vault_profile_id, workspace, Listed,
};

const P: &str = "gwco-";

async fn reset(pool: &PgPool) {
    reset_sessions(pool, P).await;
    let like = format!("{P}%");
    for sql in [
        "DELETE FROM policy_rule_targets WHERE rule_id LIKE $1",
        "DELETE FROM policy_rule_identities WHERE rule_id LIKE $1",
        "DELETE FROM policy_rules WHERE id LIKE $1",
        "DELETE FROM app_connections WHERE id LIKE $1",
        "DELETE FROM access_profile_vaults WHERE vault_id LIKE $1",
        "DELETE FROM access_profiles WHERE organization_id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

/// A connected custom OAuth app in vault `ws` whose metadata declares
/// `hosts`, as the API stores one.
async fn custom_app(pool: &PgPool, id: &str, ws: &str, hosts: &[&str]) {
    let mut metadata = serde_json::Map::new();
    metadata.insert(
        apps::DECLARED_HOSTS_KEY.to_string(),
        serde_json::json!(hosts),
    );
    sqlx::query(
        "INSERT INTO app_connections
           (id, scope, vault_id, provider, status, credentials, metadata, updated_at)
         VALUES ($1, 'workspace', $2, $3, 'connected', 'x', $4, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(apps::CUSTOM_OAUTH_PROVIDER)
    .bind(serde_json::Value::Object(metadata))
    .execute(pool)
    .await
    .unwrap();
}

/// The ids of the connections the session `id` reaches on `host`.
async fn reached(engine: &context::PolicyEngine, id: &str, host: &str) -> Vec<String> {
    let session = engine
        .find_session(&session_token(&tag_of(id)))
        .await
        .expect("the session resolves");
    let mut ids: Vec<String> = engine
        .resolve_naming(&session, host, &[])
        .await
        .expect("resolve")
        .app_connections
        .into_iter()
        .map(|c| c.id)
        .collect();
    ids.sort();
    ids
}

#[tokio::test]
async fn custom_oauth_hosts_pg_reach_only_selected_connections_on_declared_hosts() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool).await;
    let engine = engine_with_pepper(&pool, std::time::Duration::from_secs(1));
    let id = |s: &str| format!("{P}{s}");
    let (o, ws, on) = (id("org"), id("ws"), id("on"));
    org(&pool, &o).await;
    workspace(&pool, &ws, &o).await;
    vault_profile(&pool, &ws, &o).await;
    session_row(&pool, &on, &ws, &o).await;

    let (box_app, other_app, unpicked) = (id("box"), id("other"), id("unpicked"));
    custom_app(&pool, &box_app, &ws, &["api.box.com", "upload.box.com"]).await;
    custom_app(&pool, &other_app, &ws, &["api.other-cloud.com"]).await;
    // Declares the same host, and is listed, but no rule picks it.
    custom_app(&pool, &unpicked, &ws, &["api.box.com"]).await;
    for picked in [&box_app, &other_app] {
        test_support::rule(
            &pool,
            &format!("{picked}-rule"),
            &o,
            Some(&ws),
            &vault_profile_id(&ws),
            "allow",
            ("connection", &[("app_connection_id", picked)]),
        )
        .await;
    }
    for listed in [&box_app, &other_app, &unpicked] {
        lists(&pool, &on, &o, Listed::AppConnection(listed)).await;
    }

    assert_eq!(
        reached(&engine, &on, "api.box.com").await,
        std::slice::from_ref(&box_app)
    );
    assert_eq!(
        reached(&engine, &on, "upload.box.com").await,
        std::slice::from_ref(&box_app)
    );
    assert_eq!(
        reached(&engine, &on, "api.other-cloud.com").await,
        std::slice::from_ref(&other_app)
    );
    assert!(reached(&engine, &on, "api.unrelated.example")
        .await
        .is_empty());

    reset(&pool).await;
}

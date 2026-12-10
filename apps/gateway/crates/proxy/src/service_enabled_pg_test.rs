//! The service's `enabled` switch against REAL PostgreSQL: the four SELECTs the
//! gateway builds its injection rules from skip a turned-off secret or app
//! connection at both levels, whatever its permission says, and a row that
//! is on is loaded.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy service_enabled_pg

use sqlx::PgPool;

use crate::test_support::{org, test_pool, workspace};

const P: &str = "gwson-";

async fn reset(pool: &PgPool) {
    let like = format!("{P}%");
    for sql in [
        "DELETE FROM secrets WHERE id LIKE $1",
        "DELETE FROM app_connections WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

/// A secret and a connected app connection, workspace-scoped when `ws` is
/// set, else organization-scoped, both with `enabled`.
async fn services(pool: &PgPool, id: &str, ws: Option<&str>, org: &str, enabled: bool) {
    let scope = if ws.is_some() {
        "workspace"
    } else {
        "organization"
    };
    let org_id = ws.is_none().then_some(org);
    sqlx::query(
        "INSERT INTO secrets (id, scope, vault_id, organization_id, name, type, encrypted_value,
           host_pattern, enabled, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $1, 'generic', 'ciphertext', 'api.example.com', $5, now(), now())",
    )
    .bind(format!("{id}-s"))
    .bind(scope)
    .bind(ws)
    .bind(org_id)
    .bind(enabled)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app_connections (id, scope, vault_id, organization_id, provider, status,
           credentials, enabled, connected_at, updated_at)
         VALUES ($1, $2, $3, $4, 'heyreach', 'connected', 'ciphertext', $5, now(), now())",
    )
    .bind(format!("{id}-c"))
    .bind(scope)
    .bind(ws)
    .bind(org_id)
    .bind(enabled)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn service_enabled_pg_off_services_are_never_loaded() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool).await;
    let (o, w) = (format!("{P}org"), format!("{P}ws"));
    org(&pool, &o).await;
    workspace(&pool, &w, &o).await;
    let id = |s: &str| format!("{P}{s}");
    services(&pool, &id("ws-on"), Some(&w), &o, true).await;
    services(&pool, &id("ws-off"), Some(&w), &o, false).await;
    services(&pool, &id("org-on"), None, &o, true).await;
    services(&pool, &id("org-off"), None, &o, false).await;

    let s_ws: Vec<String> = db::find_secrets_by_workspace(&pool, &w)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    let s_org: Vec<String> =
        db::find_org_secrets_by_ids(&pool, &o, &[id("org-on-s"), id("org-off-s")])
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
    let c_ws: Vec<String> = db::find_app_connections_by_workspace(&pool, &w)
        .await
        .unwrap()
        .into_iter()
        .map(|r| r.id)
        .collect();
    let c_org: Vec<String> =
        db::find_org_app_connections_by_ids(&pool, &o, &[id("org-on-c"), id("org-off-c")])
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
    reset(&pool).await;

    assert_eq!(s_ws, vec![id("ws-on-s")]);
    assert_eq!(s_org, vec![id("org-on-s")]);
    assert_eq!(c_ws, vec![id("ws-on-c")]);
    assert_eq!(c_org, vec![id("org-on-c")]);
}

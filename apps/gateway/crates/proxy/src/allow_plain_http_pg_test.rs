//! The `allow_plain_http` setting against REAL PostgreSQL: the four
//! SELECTs the gateway builds its rules from read the column on secrets and
//! app connections, at both levels, and a row nobody touched reads as off.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy allow_plain_http_pg

use sqlx::PgPool;

use crate::test_support::{org, test_pool, workspace};

const P: &str = "gwph-";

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

/// A secret, workspace-scoped when `ws` is set, else organization-scoped.
/// `allow` None leaves the column to its default.
async fn secret(pool: &PgPool, id: &str, ws: Option<&str>, org: &str, allow: Option<bool>) {
    let scope = if ws.is_some() {
        "workspace"
    } else {
        "organization"
    };
    let org_id = ws.is_none().then_some(org);
    let sql = if allow.is_some() {
        "INSERT INTO secrets (id, scope, vault_id, organization_id, name, type, encrypted_value,
           host_pattern, allow_plain_http, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $1, 'generic', 'ciphertext', 'api.example.com', $5, now(), now())"
    } else {
        "INSERT INTO secrets (id, scope, vault_id, organization_id, name, type, encrypted_value,
           host_pattern, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $1, 'generic', 'ciphertext', 'api.example.com', now(), now())"
    };
    let mut q = sqlx::query(sql).bind(id).bind(scope).bind(ws).bind(org_id);
    if let Some(a) = allow {
        q = q.bind(a);
    }
    q.execute(pool).await.unwrap();
}

/// A connected app connection, scoped like [`secret`].
async fn connection(pool: &PgPool, id: &str, ws: Option<&str>, org: &str, allow: Option<bool>) {
    let scope = if ws.is_some() {
        "workspace"
    } else {
        "organization"
    };
    let org_id = ws.is_none().then_some(org);
    let sql = if allow.is_some() {
        "INSERT INTO app_connections (id, scope, vault_id, organization_id, provider, status,
           credentials, allow_plain_http, connected_at, updated_at)
         VALUES ($1, $2, $3, $4, 'heyreach', 'connected', 'ciphertext', $5, now(), now())"
    } else {
        "INSERT INTO app_connections (id, scope, vault_id, organization_id, provider, status,
           credentials, connected_at, updated_at)
         VALUES ($1, $2, $3, $4, 'heyreach', 'connected', 'ciphertext', now(), now())"
    };
    let mut q = sqlx::query(sql).bind(id).bind(scope).bind(ws).bind(org_id);
    if let Some(a) = allow {
        q = q.bind(a);
    }
    q.execute(pool).await.unwrap();
}

fn flag_of<T>(rows: &[T], id: &str, key: impl Fn(&T) -> (String, bool)) -> bool {
    rows.iter()
        .map(&key)
        .find(|(rid, _)| rid == id)
        .map(|(_, allow)| allow)
        .unwrap_or_else(|| panic!("{id} not read"))
}

#[tokio::test]
async fn allow_plain_http_pg_is_read_by_all_four_selects() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool).await;
    let (o, w) = (format!("{P}org"), format!("{P}ws"));
    org(&pool, &o).await;
    workspace(&pool, &w, &o).await;

    let id = |s: &str| format!("{P}{s}");
    secret(&pool, &id("s-ws-on"), Some(&w), &o, Some(true)).await;
    secret(&pool, &id("s-ws-default"), Some(&w), &o, None).await;
    secret(&pool, &id("s-org-on"), None, &o, Some(true)).await;
    secret(&pool, &id("s-org-off"), None, &o, Some(false)).await;
    connection(&pool, &id("c-ws-on"), Some(&w), &o, Some(true)).await;
    connection(&pool, &id("c-ws-default"), Some(&w), &o, None).await;
    connection(&pool, &id("c-org-on"), None, &o, Some(true)).await;
    connection(&pool, &id("c-org-default"), None, &o, None).await;

    let s_ws = db::find_secrets_by_workspace(&pool, &w).await.unwrap();
    let s_org = db::find_org_secrets_by_ids(&pool, &o, &[id("s-org-on"), id("s-org-off")])
        .await
        .unwrap();
    let c_ws = db::find_app_connections_by_workspace(&pool, &w)
        .await
        .unwrap();
    let c_org =
        db::find_org_app_connections_by_ids(&pool, &o, &[id("c-org-on"), id("c-org-default")])
            .await
            .unwrap();

    let s = |r: &db::SecretRow| (r.id.clone(), r.allow_plain_http);
    let c = |r: &db::AppConnectionRow| (r.id.clone(), r.allow_plain_http);
    assert!(flag_of(&s_ws, &id("s-ws-on"), s));
    assert!(flag_of(&s_org, &id("s-org-on"), s));
    assert!(flag_of(&c_ws, &id("c-ws-on"), c));
    assert!(flag_of(&c_org, &id("c-org-on"), c));
    // Negative controls: an untouched row (the migration's default) and an
    // explicit off both read as off, which refuses.
    assert!(!flag_of(&s_ws, &id("s-ws-default"), s));
    assert!(!flag_of(&s_org, &id("s-org-off"), s));
    assert!(!flag_of(&c_ws, &id("c-ws-default"), c));
    assert!(!flag_of(&c_org, &id("c-org-default"), c));

    reset(&pool).await;
}

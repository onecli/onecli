//! A deleted item against REAL PostgreSQL: every SELECT the gateway builds
//! its injection, refresh, policy host and guidance sets from, and the two
//! reads of the items shared with a vault, skip a secret
//! or app connection whose `deleted_at` is set, at both levels. A live row
//! (the column's default, null) is still loaded. A deleted source never
//! lends its key, and the refresh never re-reads a deleted connection.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy item_deleted_pg

use sqlx::PgPool;

use crate::test_support::{org, test_pool, workspace};

const P: &str = "gwid-";

async fn reset(pool: &PgPool) {
    let like = format!("{P}%");
    for sql in [
        "DELETE FROM secrets WHERE id LIKE $1",
        "DELETE FROM app_connections WHERE source_connection_id LIKE $1",
        "DELETE FROM app_connections WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

/// A secret and a connected app connection, workspace-scoped when `ws` is
/// set, else organization-scoped, both deleted when `deleted`.
async fn items(pool: &PgPool, id: &str, ws: Option<&str>, org: &str, deleted: bool) {
    let scope = if ws.is_some() {
        "workspace"
    } else {
        "organization"
    };
    let org_id = ws.is_none().then_some(org);
    sqlx::query(
        "INSERT INTO secrets (id, scope, vault_id, organization_id, name, type, encrypted_value,
           host_pattern, deleted_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $1, 'generic', 'ciphertext', 'api.example.com',
           CASE WHEN $5 THEN now() END, now(), now())",
    )
    .bind(format!("{id}-s"))
    .bind(scope)
    .bind(ws)
    .bind(org_id)
    .bind(deleted)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app_connections (id, scope, vault_id, organization_id, provider, status,
           credentials, deleted_at, connected_at, updated_at)
         VALUES ($1, $2, $3, $4, 'heyreach', 'connected', 'ciphertext',
           CASE WHEN $5 THEN now() END, now(), now())",
    )
    .bind(format!("{id}-c"))
    .bind(scope)
    .bind(ws)
    .bind(org_id)
    .bind(deleted)
    .execute(pool)
    .await
    .unwrap();
}

/// A live connection in `ws` that borrows its key from `source`.
async fn borrower(pool: &PgPool, id: &str, ws: &str, source: &str) {
    sqlx::query(
        "INSERT INTO app_connections (id, scope, vault_id, provider, status, credentials,
           source_connection_id, connected_at, updated_at)
         VALUES ($1, 'workspace', $2, 'heyreach', 'connected', 'ciphertext', $3, now(), now())",
    )
    .bind(id)
    .bind(ws)
    .bind(source)
    .execute(pool)
    .await
    .unwrap();
}

fn ids<T>(rows: Vec<T>, id: impl Fn(&T) -> String) -> Vec<String> {
    let mut out: Vec<String> = rows.iter().map(id).collect();
    out.sort();
    out
}

#[tokio::test]
async fn item_deleted_pg_deleted_items_are_never_loaded() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool).await;
    let (o, w) = (format!("{P}org"), format!("{P}ws"));
    org(&pool, &o).await;
    workspace(&pool, &w, &o).await;
    let id = |s: &str| format!("{P}{s}");
    items(&pool, &id("ws-live"), Some(&w), &o, false).await;
    items(&pool, &id("ws-gone"), Some(&w), &o, true).await;
    items(&pool, &id("org-live"), None, &o, false).await;
    items(&pool, &id("org-gone"), None, &o, true).await;
    borrower(&pool, &id("borrows-live"), &w, &id("ws-live-c")).await;
    borrower(&pool, &id("borrows-gone"), &w, &id("ws-gone-c")).await;

    let s_ws = ids(
        db::find_secrets_by_workspace(&pool, &w).await.unwrap(),
        |r| r.id.clone(),
    );
    let c_ws = ids(
        db::find_app_connections_by_workspace(&pool, &w)
            .await
            .unwrap(),
        |r| r.id.clone(),
    );
    let lent_live = db::find_source_connection_credentials_in_vault(&pool, &id("borrows-live"))
        .await
        .unwrap()
        .map(|(s, _, _)| s);
    let lent_gone_vault =
        db::find_source_connection_credentials_in_vault(&pool, &id("borrows-gone"))
            .await
            .unwrap();
    let reread_live = db::find_connected_app_credentials(&pool, &id("ws-live-c"))
        .await
        .unwrap()
        .is_some();
    let reread_gone = db::find_connected_app_credentials(&pool, &id("ws-gone-c"))
        .await
        .unwrap()
        .is_some();
    let guidance_vault = ids(
        db::find_guidance_connections_in_vault(&pool, &w, &o, &["heyreach"])
            .await
            .unwrap(),
        |r| r.id.clone(),
    );
    let hosts = inject::secret_inject::find_secret_hosts(&pool, &o, &w)
        .await
        .unwrap();
    let host_ids = {
        let mut v: Vec<String> = hosts.by_id.keys().cloned().collect();
        v.sort();
        v
    };
    // Disabled organization items, added after the reads above (some of which
    // do not filter on `enabled`) and named to the two shared-item reads.
    items(&pool, &id("org-off"), None, &o, false).await;
    for (table, row) in [("secrets", "org-off-s"), ("app_connections", "org-off-c")] {
        sqlx::query(&format!("UPDATE {table} SET enabled = false WHERE id = $1"))
            .bind(id(row))
            .execute(&pool)
            .await
            .unwrap();
    }
    let shared_s = ids(
        db::find_org_secrets_by_ids(
            &pool,
            &o,
            &[id("org-live-s"), id("org-gone-s"), id("org-off-s")],
        )
        .await
        .unwrap(),
        |r| r.id.clone(),
    );
    let shared_c = ids(
        db::find_org_app_connections_by_ids(
            &pool,
            &o,
            &[id("org-live-c"), id("org-gone-c"), id("org-off-c")],
        )
        .await
        .unwrap(),
        |r| r.id.clone(),
    );
    reset(&pool).await;

    assert_eq!(s_ws, vec![id("ws-live-s")]);
    assert_eq!(
        c_ws,
        vec![id("borrows-gone"), id("borrows-live"), id("ws-live-c")]
    );
    assert_eq!(lent_live, Some(id("ws-live-c")));
    assert_eq!(
        lent_gone_vault, None,
        "a deleted source lends no key in its vault"
    );
    assert!(reread_live);
    assert!(
        !reread_gone,
        "the refresh never re-reads a deleted connection"
    );
    assert_eq!(
        guidance_vault,
        vec![id("borrows-gone"), id("borrows-live"), id("ws-live-c")]
    );
    assert_eq!(host_ids, vec![id("org-live-s"), id("ws-live-s")]);
    assert_eq!(
        shared_s,
        vec![id("org-live-s")],
        "a deleted or disabled secret shared with a vault is never loaded"
    );
    assert_eq!(
        shared_c,
        vec![id("org-live-c")],
        "a deleted or disabled connection shared with a vault is never loaded"
    );
}

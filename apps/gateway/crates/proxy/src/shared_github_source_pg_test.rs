//! The borrowed signing key of a shared GitHub App connection against REAL
//! PostgreSQL: `db::find_source_connection_credentials_in_vault` lends the
//! source's credentials only to a connection built on it in the same vault.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy shared_github_source_pg

use db::find_source_connection_credentials_in_vault;
use sqlx::PgPool;

use crate::test_support::{org, test_pool, workspace};

/// Drop every row under `prefix`. Each test owns its prefix, so tests that
/// run at once never wipe one another's rows.
async fn reset_prefix(pool: &PgPool, prefix: &str) {
    let like = format!("{prefix}%");
    for sql in [
        // Derived rows first: they reference their source.
        "DELETE FROM app_connections WHERE id LIKE $1 AND source_connection_id IS NOT NULL",
        "DELETE FROM app_connections WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

/// A github-app connection: workspace-scoped when `ws` is set, else org-scoped
/// in `org`. `source` makes it a derived (shared) connection.
async fn connection(
    pool: &PgPool,
    id: &str,
    ws: Option<&str>,
    org: Option<&str>,
    source: Option<&str>,
    status: &str,
) {
    sqlx::query(
        "INSERT INTO app_connections
           (id, scope, vault_id, organization_id, provider, status, credentials, source_connection_id, updated_at)
         VALUES ($1, $2, $3, $4, 'github-app', $5, $6, $7, now())",
    )
    .bind(id)
    .bind(if ws.is_some() { "workspace" } else { "organization" })
    .bind(ws)
    .bind(org)
    .bind(status)
    .bind(format!("ciphertext-of-{id}"))
    .bind(source)
    .execute(pool)
    .await
    .unwrap();
}

/// The vault-only fence: for an agent on its vault's
/// profile, a source in the SAME vault lends its key.
#[tokio::test]
async fn shared_github_source_pg_in_vault_lends_from_the_same_vault() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwshv1-".to_string();
    reset_prefix(&pool, &p).await;
    let o = format!("{p}org");
    let v = format!("{p}v");
    org(&pool, &o).await;
    workspace(&pool, &v, &o).await;
    let source = format!("{p}src");
    let derived = format!("{p}d");
    connection(&pool, &source, Some(&v), None, None, "connected").await;
    connection(&pool, &derived, Some(&v), None, Some(&source), "connected").await;
    // The answer names the SOURCE row and its organization (the owner its
    // key is sealed for), never the borrowing connection.
    assert_eq!(
        find_source_connection_credentials_in_vault(&pool, &derived)
            .await
            .unwrap(),
        Some((source.clone(), o.clone(), format!("ciphertext-of-{source}")))
    );
    reset_prefix(&pool, &p).await;
}

/// The vault-only fence: another vault's source and an
/// organization-level source lend nothing.
#[tokio::test]
async fn shared_github_source_pg_in_vault_refuses_another_vault_and_the_org() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwshv2-".to_string();
    reset_prefix(&pool, &p).await;
    let o = format!("{p}org");
    let (va, vb) = (format!("{p}va"), format!("{p}vb"));
    org(&pool, &o).await;
    workspace(&pool, &va, &o).await;
    workspace(&pool, &vb, &o).await;
    let other_vault = format!("{p}src-b");
    let org_level = format!("{p}src-org");
    connection(&pool, &other_vault, Some(&vb), None, None, "connected").await;
    connection(&pool, &org_level, None, Some(&o), None, "connected").await;
    let from_b = format!("{p}d-b");
    let from_org = format!("{p}d-org");
    connection(
        &pool,
        &from_b,
        Some(&va),
        None,
        Some(&other_vault),
        "connected",
    )
    .await;
    connection(
        &pool,
        &from_org,
        Some(&va),
        None,
        Some(&org_level),
        "connected",
    )
    .await;
    for derived in [&from_b, &from_org] {
        assert_eq!(
            find_source_connection_credentials_in_vault(&pool, derived)
                .await
                .unwrap(),
            None,
            "{derived} borrows from outside its vault"
        );
    }
    reset_prefix(&pool, &p).await;
}

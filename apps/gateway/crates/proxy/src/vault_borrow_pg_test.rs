//! The borrowed GitHub App key, against REAL PostgreSQL. A connection in
//! vault A is built on a source in vault B, or on an organization source. A
//! session never borrows outside its vault.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy vault_borrow_pg

use std::sync::Arc;

use cache::CacheStore;
use sqlx::PgPool;

use crate::connect::{AppConnectionResult, PolicyEngineExt};
use crate::test_support::{org, test_pool, workspace};

const P: &str = "gwvbc-";
const HOST: &str = "api.github.com";

async fn reset(pool: &PgPool) {
    let like = format!("{P}%");
    for sql in [
        "DELETE FROM app_connections WHERE id LIKE $1 AND source_connection_id IS NOT NULL",
        "DELETE FROM app_connections WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

/// A github-app connection in `ws` of `org`; `source` makes it a derived
/// one, which stores no signing key of its own. Sealed for its own row.
async fn connection(
    engine: &context::PolicyEngine,
    id: &str,
    org: &str,
    ws: &str,
    source: Option<&str>,
) -> String {
    let mut creds = serde_json::json!({
        "type": "github_app",
        "installation_id": "1",
        "app_id": "2",
    });
    if source.is_none() {
        creds["private_key"] = serde_json::json!("not-a-real-key");
    }
    let encrypted = engine
        .crypto
        .encrypt(
            &creds.to_string(),
            &crypto::owners::APP_CONNECTION_CREDENTIALS.owner(org, id),
        )
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app_connections
           (id, scope, vault_id, provider, status, credentials, source_connection_id, updated_at)
         VALUES ($1, 'workspace', $2, 'github-app', 'connected', $3, $4, now())",
    )
    .bind(id)
    .bind(ws)
    .bind(&encrypted)
    .bind(source)
    .execute(&engine.pool)
    .await
    .unwrap();
    encrypted
}

/// The connection row as each session's connect selects it. `org` is the
/// owner organization the query answers: without it the credentials would
/// not open, and the row would read as unavailable for the wrong reason.
fn row(id: &str, org: &str, ws: &str, credentials: &str) -> db::AppConnectionRow {
    db::AppConnectionRow {
        id: id.to_string(),
        provider: "github-app".to_string(),
        scope: "workspace".to_string(),
        owner_org_id: org.to_string(),
        credentials: Some(credentials.to_string()),
        workspace_id: Some(ws.to_string()),
        ..Default::default()
    }
}

async fn request(
    engine: &context::PolicyEngine,
    conn: &db::AppConnectionRow,
    org_id: &str,
    ws: &str,
    store: &Arc<dyn CacheStore>,
) -> AppConnectionResult {
    engine
        .resolve_connection_injections(conn, HOST, org_id, ws, store.as_ref())
        .await
        .expect("resolve")
}

/// A connection in vault A built on a source in vault B: the borrow finds
/// no source in the vault, so the connection is unavailable, and nothing is
/// cached that a later request could read.
#[tokio::test]
async fn vault_borrow_pg_never_borrows_across_vaults() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool).await;
    let engine =
        context::PolicyEngine::test_with_pool(pool.clone(), std::time::Duration::from_secs(1));
    let o = format!("{P}org");
    let (va, vb) = (format!("{P}va"), format!("{P}vb"));
    org(&pool, &o).await;
    workspace(&pool, &va, &o).await;
    workspace(&pool, &vb, &o).await;
    let source = format!("{P}src-b");
    let derived = format!("{P}d-a");
    connection(&engine, &source, &o, &vb, None).await;
    let creds = connection(&engine, &derived, &o, &va, Some(&source)).await;
    let in_vault = row(&derived, &o, &va, &creds);

    let store = cache::in_memory();
    for _ in 0..2 {
        assert!(
            matches!(
                request(&engine, &in_vault, &o, &va, &store).await,
                AppConnectionResult::NoConnections
            ),
            "a session must not get a mint borrowed across vaults"
        );
    }

    reset(&pool).await;
}

/// An organization connection shared with a vault, built on another
/// organization connection's key: the borrow finds no source in
/// the vault, so the connection is refused. No key is read, no rule is
/// made, and nothing is cached, so nothing reaches the provider.
#[tokio::test]
async fn vault_borrow_pg_a_shared_connection_that_borrows_is_refused() {
    const S: &str = "gwvbs-";
    let Some(pool) = test_pool().await else {
        return;
    };
    let reset_s = |pool: PgPool| async move {
        let like = format!("{S}%");
        for sql in [
            "DELETE FROM app_connections WHERE id LIKE $1 AND source_connection_id IS NOT NULL",
            "DELETE FROM app_connections WHERE id LIKE $1",
            "DELETE FROM vaults WHERE id LIKE $1",
            "DELETE FROM organizations WHERE id LIKE $1",
        ] {
            sqlx::query(sql).bind(&like).execute(&pool).await.unwrap();
        }
    };
    reset_s(pool.clone()).await;
    let engine =
        context::PolicyEngine::test_with_pool(pool.clone(), std::time::Duration::from_secs(1));
    let o = format!("{S}org");
    let va = format!("{S}va");
    org(&pool, &o).await;
    workspace(&pool, &va, &o).await;
    let source = format!("{S}org-src");
    let derived = format!("{S}org-d");
    let mut creds = serde_json::json!({
        "type": "github_app",
        "installation_id": "1",
        "app_id": "2",
        "private_key": "not-a-real-key",
    });
    for (id, src) in [(&source, None), (&derived, Some(&source))] {
        if src.is_some() {
            creds.as_object_mut().unwrap().remove("private_key");
        }
        let encrypted = engine
            .crypto
            .encrypt(
                &creds.to_string(),
                &crypto::owners::APP_CONNECTION_CREDENTIALS.owner(&o, id),
            )
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO app_connections
               (id, scope, organization_id, provider, status, credentials, source_connection_id, updated_at)
             VALUES ($1, 'organization', $2, 'github-app', 'connected', $3, $4, now())",
        )
        .bind(id)
        .bind(&o)
        .bind(&encrypted)
        .bind(src)
        .execute(&pool)
        .await
        .unwrap();
    }
    let encrypted: (String,) =
        sqlx::query_as("SELECT credentials FROM app_connections WHERE id = $1")
            .bind(&derived)
            .fetch_one(&pool)
            .await
            .unwrap();
    // The row as the fence keeps it for vault A: no vault, the org's owner.
    let shared = db::AppConnectionRow {
        id: derived.clone(),
        provider: "github-app".to_string(),
        scope: "organization".to_string(),
        owner_org_id: o.clone(),
        credentials: Some(encrypted.0),
        workspace_id: None,
        ..Default::default()
    };
    let store = cache::in_memory();
    // The borrow itself finds no key: none is read, so none can be used.
    assert_eq!(
        engine.source_github_app_key(&shared).await,
        None,
        "a borrow must read no key from an organization source"
    );
    assert!(
        matches!(
            request(&engine, &shared, &o, &va, &store).await,
            AppConnectionResult::NoConnections
        ),
        "a shared connection that borrows must be refused, not minted"
    );
    // Nothing was cached for the vault: a second ask is refused the same way.
    assert!(matches!(
        request(&engine, &shared, &o, &va, &store).await,
        AppConnectionResult::NoConnections
    ));
    reset_s(pool.clone()).await;
}

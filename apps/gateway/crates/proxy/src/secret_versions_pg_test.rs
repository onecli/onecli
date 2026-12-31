//! `db::secret_versions` against REAL PostgreSQL: the version of each
//! named secret's value, fenced by the organization (a vault's secret
//! through its vault, a shared one by its own column), and nothing for a
//! removed secret. The rests door holds a refused sign-in's rest to it.
//! And `db::update_secret_value`, which stores a refreshed token only over
//! the version it was refreshed from.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy secret_versions_pg

use sqlx::PgPool;

use crate::test_support::{org, test_pool, workspace};

/// Its own prefixes: the source value scenes run alongside under `gwsv-`, and
/// a reset of `gwsv-%` would delete their rows mid-test.
const P: &str = "gwsver-";
const REFRESH: &str = "gwsvref-";

async fn reset(pool: &PgPool, prefix: &str) {
    let like = format!("{prefix}%");
    for sql in [
        "DELETE FROM audit_logs WHERE organization_id LIKE $1",
        "DELETE FROM secrets WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

/// An Anthropic key at `version`: in vault `ws` when set, else shared from
/// `org`.
async fn key(pool: &PgPool, id: &str, ws: Option<&str>, org: &str, version: i32) {
    let scope = if ws.is_some() {
        "workspace"
    } else {
        "organization"
    };
    sqlx::query(
        "INSERT INTO secrets (id, scope, vault_id, organization_id, name, type, encrypted_value,
           host_pattern, current_version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $1, 'anthropic', 'ciphertext', 'api.anthropic.com', $5, now(), now())",
    )
    .bind(id)
    .bind(scope)
    .bind(ws)
    .bind(ws.is_none().then_some(org))
    .bind(version)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn secret_versions_pg_reads_each_value_version_in_its_organization_only() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool, P).await;
    let id = |s: &str| format!("{P}{s}");
    let (mine, other) = (id("org"), id("other-org"));
    org(&pool, &mine).await;
    org(&pool, &other).await;
    workspace(&pool, &id("ws"), &mine).await;
    workspace(&pool, &id("other-ws"), &other).await;
    key(&pool, &id("vault-key"), Some(&id("ws")), &mine, 3).await;
    key(&pool, &id("shared-key"), None, &mine, 5).await;
    key(&pool, &id("removed"), Some(&id("ws")), &mine, 2).await;
    sqlx::query("UPDATE secrets SET deleted_at = now() WHERE id = $1")
        .bind(id("removed"))
        .execute(&pool)
        .await
        .unwrap();
    key(
        &pool,
        &id("their-vault-key"),
        Some(&id("other-ws")),
        &other,
        7,
    )
    .await;
    key(&pool, &id("their-shared-key"), None, &other, 9).await;

    let ids = [
        "vault-key",
        "shared-key",
        "removed",
        "their-vault-key",
        "their-shared-key",
        "none",
    ]
    .map(id);
    let read = db::secret_versions(&pool, &mine, &ids).await.unwrap();
    assert_eq!(
        read,
        [(id("vault-key"), 3), (id("shared-key"), 5)]
            .into_iter()
            .collect()
    );
    assert!(db::secret_versions(&pool, &mine, &[])
        .await
        .unwrap()
        .is_empty());

    reset(&pool, P).await;
}

/// A ChatGPT sign-in whose token is refreshed while a person replaces it,
/// perhaps with another account's: the refresh writes nothing, and no
/// rotation is recorded. A refresh of the value now in place lands, and does
/// not move the version: it is the same sign-in.
#[tokio::test]
async fn secret_versions_pg_a_refresh_lands_only_over_the_version_it_started_from() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool, REFRESH).await;
    let (o, k) = (format!("{REFRESH}org"), format!("{REFRESH}key"));
    org(&pool, &o).await;
    key(&pool, &k, None, &o, 2).await;

    for (from, landed, stored, rotations) in
        [(1, false, "ciphertext", 0), (2, true, "refreshed", 1)]
    {
        assert_eq!(
            db::update_secret_value(&pool, &k, from, "refreshed")
                .await
                .unwrap(),
            landed,
            "from version {from}"
        );
        let after: (String, i32, i64) = sqlx::query_as(
            "SELECT encrypted_value, current_version,
                    (SELECT count(*) FROM audit_logs WHERE metadata->>'serviceId' = s.id)
             FROM secrets s WHERE id = $1",
        )
        .bind(&k)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(after, (stored.to_string(), 2, rotations));
    }

    reset(&pool, REFRESH).await;
}

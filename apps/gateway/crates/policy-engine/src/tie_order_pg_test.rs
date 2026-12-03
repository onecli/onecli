//! The order of two rules that share a priority, over a REAL Postgres, through
//! the two production loaders.
//!
//! A publish gives every rule a new row `id`, so the row id cannot hold a tie
//! still from one publish to the next. `logical_id` is copied onto every
//! published row of a rule, so it can. The loaders therefore order by
//! priority, then `logical_id`, then `id`.
//!
//! The rows here are planted with their row ids in the OPPOSITE order to their
//! stable ids, so `ORDER BY r.priority, r.id` returns them the other way round
//! and this test fails on it.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//! skipped locally when unset, but it MUST run in CI.
use super::loaders::find_published_policy_rules_v2_by_org;
use db::{create_pool, find_published_policy_rules_v2_by_workspace};
use sqlx::PgPool;

const ORG: &str = "gwtie-org";
const WORKSPACE: &str = "gwtie-ws";

async fn test_pool() -> Option<PgPool> {
    let Ok(url) = std::env::var("GATEWAY_TEST_DATABASE_URL") else {
        assert!(
            std::env::var("CI").is_err(),
            "GATEWAY_TEST_DATABASE_URL must be set in CI: the rule order tests must not silently skip"
        );
        eprintln!("skipping: GATEWAY_TEST_DATABASE_URL unset");
        return None;
    };
    Some(create_pool(&url).await.expect("connect to test database"))
}

async fn clean(pool: &PgPool) {
    for sql in [
        "DELETE FROM policy_rules WHERE id LIKE 'gwtie-%'",
        "DELETE FROM vaults WHERE id = 'gwtie-ws'",
        "DELETE FROM organizations WHERE id = 'gwtie-org'",
    ] {
        sqlx::query(sql).execute(pool).await.expect("clean");
    }
}

/// One published, enabled rule of generation 1.
async fn plant(pool: &PgPool, scope: &str, id: &str, logical_id: &str, priority: i32) {
    let (organization_id, workspace_id) = if scope == "organization" {
        (Some(ORG), None)
    } else {
        (None, Some(WORKSPACE))
    };
    sqlx::query(
        "INSERT INTO policy_rules
           (id, scope, organization_id, vault_id, status, generation, priority,
            enabled, is_default, logical_id, source, name, action, require_approval,
            updated_at)
         VALUES ($1, $2, $3, $4, 'published', 1, $5, true, false, $6, 'custom', $6,
                 'allow', false, now())",
    )
    .bind(id)
    .bind(scope)
    .bind(organization_id)
    .bind(workspace_id)
    .bind(priority)
    .bind(logical_id)
    .execute(pool)
    .await
    .expect("plant a rule");
}

#[tokio::test]
async fn both_loaders_order_a_tie_by_the_stable_id_then_the_row_id() {
    let Some(pool) = test_pool().await else {
        return;
    };
    clean(&pool).await;
    sqlx::query(
        "INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, $1, $1, now())",
    )
    .bind(ORG)
    .execute(&pool)
    .await
    .expect("org");
    sqlx::query(
        "INSERT INTO vaults (id, organization_id, created_at, updated_at) VALUES ($1, $2, now(), now())",
    )
    .bind(WORKSPACE)
    .bind(ORG)
    .execute(&pool)
    .await
    .expect("workspace");

    for (scope, tag) in [("workspace", "w"), ("organization", "o")] {
        // Priority 5, three ways: two stable ids whose row ids run the other
        // way, and two rows that share a stable id. Priority 1 still leads.
        plant(
            &pool,
            scope,
            &format!("gwtie-{tag}-row-1"),
            "gwtie-stable-b",
            5,
        )
        .await;
        plant(
            &pool,
            scope,
            &format!("gwtie-{tag}-row-2"),
            "gwtie-stable-a",
            5,
        )
        .await;
        plant(
            &pool,
            scope,
            &format!("gwtie-{tag}-row-4"),
            "gwtie-stable-c",
            5,
        )
        .await;
        plant(
            &pool,
            scope,
            &format!("gwtie-{tag}-row-3"),
            "gwtie-stable-c",
            5,
        )
        .await;
        plant(
            &pool,
            scope,
            &format!("gwtie-{tag}-row-9"),
            "gwtie-stable-z",
            1,
        )
        .await;
    }

    let workspace = find_published_policy_rules_v2_by_workspace(&pool, WORKSPACE)
        .await
        .expect("workspace rules");
    let organization = find_published_policy_rules_v2_by_org(&pool, ORG)
        .await
        .expect("organization rules");
    clean(&pool).await;

    let ids = |rows: &[db::PolicyRuleV2Row]| -> Vec<String> {
        rows.iter().map(|r| r.id.clone()).collect()
    };
    assert_eq!(
        ids(&workspace),
        [
            "gwtie-w-row-9",
            "gwtie-w-row-2",
            "gwtie-w-row-1",
            "gwtie-w-row-3",
            "gwtie-w-row-4"
        ],
        "workspace rules: priority, then stable id, then row id"
    );
    assert_eq!(
        ids(&organization),
        [
            "gwtie-o-row-9",
            "gwtie-o-row-2",
            "gwtie-o-row-1",
            "gwtie-o-row-3",
            "gwtie-o-row-4"
        ],
        "organization rules: priority, then stable id, then row id"
    );
}

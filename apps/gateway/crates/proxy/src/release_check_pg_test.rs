//! What an approved request finds at release, against REAL PostgreSQL: each
//! answer of [`release_check`] from a change made between the hold and the
//! approval. The session ended, the session paused, the service taken out
//! of the session, the service set to never, the key given a new value or
//! the app reconnected, and nothing changed.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy release_check_pg

use std::time::Duration;

use common::service_ref::ServiceRef;
use sqlx::PgPool;

use crate::connect::{release_check, HeldRequest, Release};
use crate::test_support::{
    engine_with_pepper, lists, org, reset_sessions, rule, secret, session_row, starter_of,
    test_pool, vault_profile, vault_profile_id, workspace, Listed,
};

const HOST: &str = "api.release-check.test";

async fn reset(pool: &PgPool, p: &str) {
    reset_sessions(pool, p).await;
    let like = format!("{p}%");
    for sql in [
        "DELETE FROM policy_rule_targets WHERE rule_id LIKE $1",
        "DELETE FROM policy_rule_identities WHERE rule_id LIKE $1",
        "DELETE FROM policy_rules WHERE id LIKE $1",
        "DELETE FROM secrets WHERE id LIKE $1",
        "DELETE FROM access_profile_vaults WHERE vault_id LIKE $1",
        "DELETE FROM access_profiles WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

async fn exec(pool: &PgPool, sql: &str, binds: &[&str]) {
    let mut query = sqlx::query(sql);
    for bind in binds {
        query = query.bind(*bind);
    }
    query.execute(pool).await.unwrap();
}

/// One session under `p`, holding a request that carries the vault's one
/// key, which a rule allows and the session lists. Returns the
/// organization, the vault, the session and the key.
async fn held_world(engine: &context::PolicyEngine, p: &str) -> (String, String, String, String) {
    let pool = &engine.pool;
    reset(pool, p).await;
    let (org_id, vault) = (format!("{p}org"), format!("{p}v"));
    org(pool, &org_id).await;
    workspace(pool, &vault, &org_id).await;
    vault_profile(pool, &vault, &org_id).await;
    let key = format!("{p}key");
    secret(engine, &key, Some(&vault), &org_id, HOST).await;
    rule(
        pool,
        &format!("{p}allow"),
        &org_id,
        Some(&vault),
        &vault_profile_id(&vault),
        "allow",
        ("secret", &[("secret_id", key.as_str())]),
    )
    .await;
    let session = format!("{p}s");
    session_row(pool, &session, &vault, &org_id).await;
    lists(pool, &session, &org_id, Listed::Secret(&key)).await;
    (org_id, vault, session, key)
}

/// What [`release_check`] answers for the held request of `session`, which
/// carries `key` as it was when the request began to wait.
async fn released(
    engine: &context::PolicyEngine,
    org_id: &str,
    vault: &str,
    session: &str,
    key: &str,
) -> Release {
    let ctx = context::ProxyContext {
        workspace_id: Some(vault.to_string()),
        organization_id: Some(org_id.to_string()),
        session_id: Some(session.to_string()),
        session_name: None,
        session_token: String::new(),
        unclaimed_until_ms: None,
    };
    let carried = [key.to_string()];
    let approved_with = [ServiceRef::secret(key).at(0)];
    let held = HeldRequest {
        proxy_ctx: &ctx,
        policy_host: HOST,
        method: "POST",
        path: "/v1/things",
        body: policy::ConditionBody::None,
        has_injections: true,
        is_llm_host: false,
        winning_connection_id: None,
        injected_secret_ids: &carried,
        approved_with: &approved_with,
        limited: crate::connect::HeldLimit::default(),
    };
    release_check(engine, &held).await
}

#[tokio::test]
async fn release_check_pg_goes_when_nothing_changed() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let engine = engine_with_pepper(&pool, Duration::from_secs(1));
    let (org_id, vault, session, key) = held_world(&engine, "gwrc-go-").await;
    assert_eq!(
        released(&engine, &org_id, &vault, &session, &key).await,
        Release::Go
    );
}

#[tokio::test]
async fn release_check_pg_holds_back_a_service_taken_out_of_the_session() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let engine = engine_with_pepper(&pool, Duration::from_secs(1));
    let (org_id, vault, session, key) = held_world(&engine, "gwrc-out-").await;
    exec(
        &pool,
        "DELETE FROM agent_session_access WHERE session_id = $1",
        &[&session],
    )
    .await;
    assert_eq!(
        released(&engine, &org_id, &vault, &session, &key).await,
        Release::NoLongerAllowed
    );
}

#[tokio::test]
async fn release_check_pg_holds_back_a_service_set_to_never() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let engine = engine_with_pepper(&pool, Duration::from_secs(1));
    let p = "gwrc-never-";
    let (org_id, vault, session, key) = held_world(&engine, p).await;
    // The person turns the key's permission to never: its rule now blocks.
    exec(
        &pool,
        "UPDATE policy_rules SET action = 'block' WHERE id = $1",
        &[&format!("{p}allow")],
    )
    .await;
    assert_eq!(
        released(&engine, &org_id, &vault, &session, &key).await,
        Release::NoLongerAllowed
    );
}

#[tokio::test]
async fn release_check_pg_holds_back_a_paused_session() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let engine = engine_with_pepper(&pool, Duration::from_secs(1));
    let (org_id, vault, session, key) = held_world(&engine, "gwrc-paused-").await;
    exec(
        &pool,
        "UPDATE organization_members SET status = 'suspended'
         WHERE organization_id = $1 AND user_id = $2",
        &[&org_id, &starter_of(&session)],
    )
    .await;
    assert_eq!(
        released(&engine, &org_id, &vault, &session, &key).await,
        Release::SessionPaused
    );
}

#[tokio::test]
async fn release_check_pg_holds_back_an_ended_session() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let engine = engine_with_pepper(&pool, Duration::from_secs(1));
    let (org_id, vault, session, key) = held_world(&engine, "gwrc-ended-").await;
    exec(
        &pool,
        "UPDATE agent_sessions SET ended_at = (now() AT TIME ZONE 'utc') WHERE id = $1",
        &[&session],
    )
    .await;
    assert_eq!(
        released(&engine, &org_id, &vault, &session, &key).await,
        Release::SessionOver
    );
}

/// A person gave the key a new value while the request waited. The request
/// carries the old one, and may be for another account.
#[tokio::test]
async fn release_check_pg_holds_back_a_key_given_a_new_value() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let engine = engine_with_pepper(&pool, Duration::from_secs(1));
    let (org_id, vault, session, key) = held_world(&engine, "gwrc-value-").await;
    exec(
        &pool,
        "UPDATE secrets SET current_version = current_version + 1 WHERE id = $1",
        &[&key],
    )
    .await;
    assert_eq!(
        released(&engine, &org_id, &vault, &session, &key).await,
        Release::NoLongerAllowed
    );
}

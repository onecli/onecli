//! What an open WebSocket's own check finds, against REAL PostgreSQL: each
//! answer of [`open_call_check`] after a change made while the socket is
//! open. A new upgrade would not be let through with the key it carries
//! once the key is taken out of the session, deleted or set to never, or
//! once a rule blocks it or asks for approval. Nothing changed, or another
//! service taken out, keeps it. A session that is over or paused is left to
//! the session's own watch.
//!
//! The check reads through the cache a new upgrade reads, so each change is
//! followed by the flush the API sends after it.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy open_call_check_pg

use std::sync::Arc;
use std::time::Duration;

use cache::CacheStore;
use sqlx::PgPool;

use crate::connect::{
    connect_cache_prefix, injection_cache_prefix, open_call_check, release_check, Allowed,
    HeldRequest, OpenCall, Release,
};
use crate::test_support::{
    engine_with_pepper, lists, org, reset_sessions, rule, secret, session_row, starter_of,
    test_pool, vault_profile, vault_profile_id, workspace, Listed,
};

const HOST: &str = "api.open-call-check.test";
const OTHER_HOST: &str = "api.open-call-other.test";
const PATH: &str = "/v1/stream";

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

/// One session under `p` with a WebSocket open on `HOST`, carrying the
/// vault's key, which a rule allows and the session lists. The session also
/// lists a second key, for another host, allowed by its own rule.
struct World {
    org: String,
    vault: String,
    session: String,
    key: String,
    other_key: String,
    allow: String,
    call: OpenCall,
    cache: Arc<dyn CacheStore>,
}

impl World {
    async fn new(engine: &context::PolicyEngine, p: &str) -> Self {
        let pool = &engine.pool;
        reset(pool, p).await;
        let (org_id, vault) = (format!("{p}org"), format!("{p}v"));
        org(pool, &org_id).await;
        workspace(pool, &vault, &org_id).await;
        vault_profile(pool, &vault, &org_id).await;
        let session = format!("{p}s");
        let token = session_row(pool, &session, &vault, &org_id).await;
        let mut keys = Vec::new();
        for (name, host) in [("key", HOST), ("otherkey", OTHER_HOST)] {
            let key = format!("{p}{name}");
            secret(engine, &key, Some(&vault), &org_id, host).await;
            let allow = format!("{p}allow-{name}");
            rule(
                pool,
                &allow,
                &org_id,
                Some(&vault),
                &vault_profile_id(&vault),
                "allow",
                ("secret", &[("secret_id", key.as_str())]),
            )
            .await;
            lists(pool, &session, &org_id, Listed::Secret(&key)).await;
            keys.push((key, allow));
        }
        let [(key, allow), (other_key, _)] = <[(String, String); 2]>::try_from(keys).unwrap();
        let call = OpenCall {
            proxy_ctx: Arc::new(context::ProxyContext {
                workspace_id: Some(vault.clone()),
                organization_id: Some(org_id.clone()),
                session_id: Some(session.clone()),
                session_name: None,
                session_token: token,
                unclaimed_until_ms: None,
            }),
            policy_host: HOST.to_string(),
            path: PATH.to_string(),
            has_injections: true,
            is_llm_host: false,
            winning_connection_id: None,
            injected_secret_ids: vec![key.clone()],
            access_limit: None,
            host: HOST.to_string(),
            headers: hyper::HeaderMap::new(),
        };
        Self {
            org: org_id,
            vault,
            session,
            key,
            other_key,
            allow,
            call,
            cache: cache::in_memory(),
        }
    }

    /// The flush the API sends after it changes the vault, as the gateway
    /// takes it: the vault's cached answers are dropped.
    async fn flush(&self) {
        for prefix in [
            connect_cache_prefix(&self.org, &self.vault),
            injection_cache_prefix(&self.org, &self.vault),
        ] {
            self.cache.del_by_prefix(&prefix).await;
        }
    }

    /// What the socket's check answers now.
    async fn check(&self, engine: &context::PolicyEngine) -> Allowed {
        open_call_check(engine, &*self.cache, &self.call).await
    }

    /// The check when the socket opened, which finds it allowed, then
    /// `change` and the flush, then the check that follows.
    async fn after(&self, engine: &context::PolicyEngine, change: &str, binds: &[&str]) -> Allowed {
        assert_eq!(
            self.check(engine).await,
            Allowed::Yes,
            "allowed when opened"
        );
        exec(&engine.pool, change, binds).await;
        self.flush().await;
        self.check(engine).await
    }
}

async fn engine() -> Option<context::PolicyEngine> {
    let pool = test_pool().await?;
    Some(engine_with_pepper(&pool, Duration::from_secs(1)))
}

#[tokio::test]
async fn open_call_check_pg_keeps_it_when_nothing_changed() {
    let Some(engine) = engine().await else {
        return;
    };
    let world = World::new(&engine, "gwoc-same-").await;
    assert_eq!(world.check(&engine).await, Allowed::Yes);
    world.flush().await;
    assert_eq!(world.check(&engine).await, Allowed::Yes);
}

#[tokio::test]
async fn open_call_check_pg_closes_it_when_its_service_is_taken_out_of_the_session() {
    let Some(engine) = engine().await else {
        return;
    };
    let world = World::new(&engine, "gwoc-out-").await;
    let answer = world
        .after(
            &engine,
            "DELETE FROM agent_session_access WHERE session_id = $1 AND secret_id = $2",
            &[&world.session, &world.key],
        )
        .await;
    assert_eq!(answer, Allowed::No);
}

#[tokio::test]
async fn open_call_check_pg_keeps_it_when_another_service_is_taken_out() {
    let Some(engine) = engine().await else {
        return;
    };
    let world = World::new(&engine, "gwoc-other-").await;
    let answer = world
        .after(
            &engine,
            "DELETE FROM agent_session_access WHERE session_id = $1 AND secret_id = $2",
            &[&world.session, &world.other_key],
        )
        .await;
    assert_eq!(answer, Allowed::Yes);
}

#[tokio::test]
async fn open_call_check_pg_closes_it_when_its_service_is_deleted() {
    let Some(engine) = engine().await else {
        return;
    };
    let world = World::new(&engine, "gwoc-deleted-").await;
    let answer = world
        .after(&engine, "DELETE FROM secrets WHERE id = $1", &[&world.key])
        .await;
    assert_eq!(answer, Allowed::No);
}

#[tokio::test]
async fn open_call_check_pg_closes_it_when_its_service_is_turned_off() {
    let Some(engine) = engine().await else {
        return;
    };
    let world = World::new(&engine, "gwoc-off-").await;
    let answer = world
        .after(
            &engine,
            "UPDATE secrets SET enabled = false WHERE id = $1",
            &[&world.key],
        )
        .await;
    assert_eq!(answer, Allowed::No);
}

#[tokio::test]
async fn open_call_check_pg_closes_it_when_its_service_is_set_to_never() {
    let Some(engine) = engine().await else {
        return;
    };
    let world = World::new(&engine, "gwoc-never-").await;
    // The person turns the key's permission to never: its rule now blocks.
    let answer = world
        .after(
            &engine,
            "UPDATE policy_rules SET action = 'block' WHERE id = $1",
            &[&world.allow],
        )
        .await;
    assert_eq!(answer, Allowed::No);
}

#[tokio::test]
async fn open_call_check_pg_closes_it_when_its_service_is_set_to_ask() {
    let Some(engine) = engine().await else {
        return;
    };
    let world = World::new(&engine, "gwoc-ask-").await;
    // A WebSocket cannot wait for an approval: a new upgrade is refused.
    let answer = world
        .after(
            &engine,
            "UPDATE policy_rules SET require_approval = true WHERE id = $1",
            &[&world.allow],
        )
        .await;
    assert_eq!(answer, Allowed::No);
}

#[tokio::test]
async fn open_call_check_pg_closes_it_when_a_new_rule_blocks_it() {
    let Some(engine) = engine().await else {
        return;
    };
    let p = "gwoc-rule-";
    let world = World::new(&engine, p).await;
    assert_eq!(world.check(&engine).await, Allowed::Yes);
    let block = format!("{p}block");
    rule(
        &engine.pool,
        &block,
        &world.org,
        Some(&world.vault),
        &vault_profile_id(&world.vault),
        "block",
        ("network", &[("host_pattern", HOST)]),
    )
    .await;
    // Ahead of the key's own rule.
    exec(
        &engine.pool,
        "UPDATE policy_rules SET priority = 0 WHERE id = $1",
        &[&block],
    )
    .await;
    world.flush().await;
    assert_eq!(world.check(&engine).await, Allowed::No);
}

/// Until the vault is flushed the check answers as a new upgrade would,
/// from the cache: the flush is what tells it.
#[tokio::test]
async fn open_call_check_pg_reads_the_change_when_the_vault_is_flushed() {
    let Some(engine) = engine().await else {
        return;
    };
    let world = World::new(&engine, "gwoc-told-").await;
    assert_eq!(world.check(&engine).await, Allowed::Yes);
    exec(
        &engine.pool,
        "DELETE FROM agent_session_access WHERE session_id = $1 AND secret_id = $2",
        &[&world.session, &world.key],
    )
    .await;
    assert_eq!(world.check(&engine).await, Allowed::Yes);
    world.flush().await;
    assert_eq!(world.check(&engine).await, Allowed::No);
}

#[tokio::test]
async fn open_call_check_pg_leaves_a_paused_session_to_its_watch() {
    let Some(engine) = engine().await else {
        return;
    };
    let world = World::new(&engine, "gwoc-paused-").await;
    let answer = world
        .after(
            &engine,
            "UPDATE organization_members SET status = 'suspended'
             WHERE organization_id = $1 AND user_id = $2",
            &[&world.org, &starter_of(&world.session)],
        )
        .await;
    assert_eq!(answer, Allowed::Unknown);
}

#[tokio::test]
async fn open_call_check_pg_leaves_an_ended_session_to_its_watch() {
    let Some(engine) = engine().await else {
        return;
    };
    let world = World::new(&engine, "gwoc-ended-").await;
    let answer = world
        .after(
            &engine,
            "UPDATE agent_sessions SET ended_at = (now() AT TIME ZONE 'utc') WHERE id = $1",
            &[&world.session],
        )
        .await;
    assert_eq!(answer, Allowed::Unknown);
}

/// The same change lets a held request go: it holds the approval that a
/// rule asking for one wants. The two share one decision, which only this
/// tells apart.
#[tokio::test]
async fn open_call_check_pg_and_a_held_request_differ_only_on_ask() {
    let Some(engine) = engine().await else {
        return;
    };
    let world = World::new(&engine, "gwoc-held-").await;
    exec(
        &engine.pool,
        "UPDATE policy_rules SET require_approval = true WHERE id = $1",
        &[&world.allow],
    )
    .await;
    let carried = [world.key.clone()];
    let held = HeldRequest {
        proxy_ctx: &world.call.proxy_ctx,
        policy_host: HOST,
        method: "GET",
        path: PATH,
        body: policy::ConditionBody::None,
        has_injections: true,
        is_llm_host: false,
        winning_connection_id: None,
        injected_secret_ids: &carried,
        approved_with: &[],
        limited: crate::connect::HeldLimit::default(),
    };
    assert_eq!(release_check(&engine, &held).await, Release::Go);
    assert_eq!(world.check(&engine).await, Allowed::No);
}

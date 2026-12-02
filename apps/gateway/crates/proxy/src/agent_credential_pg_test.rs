//! An agent's `oc_agent_` credential on the proxy, against
//! REAL PostgreSQL: the lookup by id, the hash compare, the expiry, the
//! pepper and its earlier values, the last-used write, and the rule that a
//! token of one family is never compared with another family's rows.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy agent_credential_pg

use std::sync::Arc;
use std::time::Duration;

use sqlx::PgPool;

use context::credentials::CredentialHasher;

use crate::connect::{ConnectError, PolicyEngineExt};
use crate::test_support::{agent_row, on_vault_profile, org, test_pool, workspace};

const PEPPER: &str = "agent-credential-pg-pepper-0123456789abcdefghij";
const EARLIER: &str = "agent-credential-pg-earlier-0123456789abcdefghi";
const SECRET: &str = "0000000000000000000000000000000000000000000";
const OTHER_SECRET: &str = "1111111111111111111111111111111111111111111";

async fn reset(pool: &PgPool, p: &str) {
    let like = format!("{p}%");
    for sql in [
        "DELETE FROM agent_credentials WHERE id LIKE $1",
        "DELETE FROM agents WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

/// An agent on its vault's profile, so a good credential resolves.
async fn agent(pool: &PgPool, id: &str, vault: &str, org: &str) {
    agent_row(pool, id, vault).await;
    on_vault_profile(pool, id, vault, org).await;
}

/// A token whose id is `tag` padded to 12 characters of the id alphabet.
fn token(tag: &str, secret: &str) -> (String, String) {
    let id = format!("{tag:a<12}");
    assert_eq!(id.len(), 12, "tag too long: {tag}");
    (format!("oc_agent_{id}_{secret}"), id)
}

/// A credential row for `agent_id`, hashed under `pepper`. Its row id is the
/// agent's id, so the test prefix cleans it up.
async fn credential(pool: &PgPool, agent_id: &str, org_id: &str, token: &str, pepper: &str) {
    let token_id = context::credentials::agent_token_id(token).expect("a well-formed token");
    let hash = CredentialHasher::new(pepper, "")
        .hash(token)
        .expect("a hash");
    sqlx::query(
        "INSERT INTO agent_credentials
           (id, organization_id, agent_id, token_id, secret_hash, created_via, created_by)
         VALUES ($1, $2, $1, $3, $4, 'connect', 'test')",
    )
    .bind(agent_id)
    .bind(org_id)
    .bind(token_id)
    .bind(hash)
    .execute(pool)
    .await
    .unwrap();
}

fn engine(pool: &PgPool, current: &str, old: &str) -> context::PolicyEngine {
    let mut engine = context::PolicyEngine::test_with_pool(pool.clone(), Duration::from_secs(1));
    engine.credentials = Arc::new(CredentialHasher::new(current, old));
    engine
}

async fn refused(engine: &context::PolicyEngine, token: &str) -> bool {
    matches!(
        engine.find_agent(token).await,
        Err(ConnectError::InvalidToken)
    )
}

async fn last_used_age_secs(pool: &PgPool, id: &str) -> Option<f64> {
    let (age,): (Option<f64>,) = sqlx::query_as(
        "SELECT extract(epoch FROM ((now() AT TIME ZONE 'utc') - last_used_at))::float8
         FROM agent_credentials WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    age
}

async fn stored_hash(pool: &PgPool, id: &str) -> String {
    let (hash,): (String,) =
        sqlx::query_as("SELECT secret_hash FROM agent_credentials WHERE id = $1")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap();
    hash
}

/// Waits for a background write, up to five seconds.
async fn eventually<F, Fut>(what: &str, mut check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    for _ in 0..100 {
        if check().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("never happened: {what}");
}

#[tokio::test]
async fn agent_credential_pg_is_checked_by_id_hash_and_expiry() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwac-chk-";
    reset(&pool, p).await;
    let (org_id, vault) = (format!("{p}org"), format!("{p}v"));
    org(&pool, &org_id).await;
    workspace(&pool, &vault, &org_id).await;
    let engine = engine(&pool, PEPPER, "");

    // A live credential resolves to its agent, and carries its id.
    let live = format!("{p}live");
    let (live_token, live_id) = token("chklive", SECRET);
    agent(&pool, &live, &vault, &org_id).await;
    credential(&pool, &live, &org_id, &live_token, PEPPER).await;
    let found = engine.find_agent(&live_token).await.expect("the agent");
    assert_eq!(found.id, live);
    assert_eq!(found.workspace_id, vault);
    assert_eq!(found.organization_id, org_id);
    assert_eq!(found.credential_token_id.as_deref(), Some(live_id.as_str()));
    assert_eq!(found.credential_expires_at_ms, None);

    // The same id with another secret: the hash decides, not the id.
    let (wrong_secret, _) = token("chklive", OTHER_SECRET);
    assert!(refused(&engine, &wrong_secret).await);
    // An id nobody has.
    assert!(refused(&engine, &token("chknone", SECRET).0).await);

    // Expiry: ahead is accepted and carried, past is refused.
    let ahead = format!("{p}ahead");
    let (ahead_token, _) = token("chkahead", SECRET);
    agent(&pool, &ahead, &vault, &org_id).await;
    credential(&pool, &ahead, &org_id, &ahead_token, PEPPER).await;
    sqlx::query(
        "UPDATE agent_credentials SET expires_at = (now() AT TIME ZONE 'utc') + interval '1 hour' WHERE id = $1",
    )
    .bind(&ahead)
    .execute(&pool)
    .await
    .unwrap();
    let expires = engine
        .find_agent(&ahead_token)
        .await
        .expect("not yet expired")
        .credential_expires_at_ms
        .expect("an expiry");
    let in_an_hour = context::credentials::now_ms() + 3_600_000;
    assert!(
        (expires - in_an_hour).abs() < 60_000,
        "expiry {expires} is not about an hour ahead of {in_an_hour}: the column is read in another time zone"
    );
    sqlx::query(
        "UPDATE agent_credentials SET expires_at = (now() AT TIME ZONE 'utc') - interval '1 second' WHERE id = $1",
    )
    .bind(&ahead)
    .execute(&pool)
    .await
    .unwrap();
    assert!(refused(&engine, &ahead_token).await);

    // Stopped: the row stays, and finds nothing.
    let stopped = format!("{p}stopped");
    let (stopped_token, _) = token("chkstopped", SECRET);
    agent(&pool, &stopped, &vault, &org_id).await;
    credential(&pool, &stopped, &org_id, &stopped_token, PEPPER).await;
    assert_eq!(engine.find_agent(&stopped_token).await.unwrap().id, stopped);
    sqlx::query(
        "UPDATE agent_credentials SET revoked_at = (now() AT TIME ZONE 'utc') WHERE id = $1",
    )
    .bind(&stopped)
    .execute(&pool)
    .await
    .unwrap();
    assert!(refused(&engine, &stopped_token).await);

    // A credential row that names another organization than its agent's.
    let other_org = format!("{p}org-other");
    org(&pool, &other_org).await;
    let crossed = format!("{p}crossed");
    let (crossed_token, _) = token("chkcrossed", SECRET);
    agent(&pool, &crossed, &vault, &org_id).await;
    credential(&pool, &crossed, &other_org, &crossed_token, PEPPER).await;
    assert!(refused(&engine, &crossed_token).await);
    sqlx::query("UPDATE agent_credentials SET organization_id = $2 WHERE id = $1")
        .bind(&crossed)
        .bind(&org_id)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(engine.find_agent(&crossed_token).await.unwrap().id, crossed);

    // A stored hash that is not a hash never matches anything.
    sqlx::query("UPDATE agent_credentials SET secret_hash = $2 WHERE id = $1")
        .bind(&live)
        .bind(&live_token)
        .execute(&pool)
        .await
        .unwrap();
    assert!(refused(&engine, &live_token).await);

    reset(&pool, p).await;
}

#[tokio::test]
async fn agent_credential_pg_needs_the_pepper_it_was_hashed_with() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwac-pep-";
    reset(&pool, p).await;
    let (org_id, vault) = (format!("{p}org"), format!("{p}v"));
    org(&pool, &org_id).await;
    workspace(&pool, &vault, &org_id).await;

    // Two credentials hashed under the earlier pepper.
    let (used, unused) = (format!("{p}used"), format!("{p}unused"));
    let (used_token, _) = token("pepused", SECRET);
    let (unused_token, _) = token("pepunused", SECRET);
    for (id, tok) in [(&used, &used_token), (&unused, &unused_token)] {
        agent(&pool, id, &vault, &org_id).await;
        credential(&pool, id, &org_id, tok, EARLIER).await;
    }
    let under_earlier = stored_hash(&pool, &used).await;

    // No pepper at all: refused, and never by falling back to anything.
    assert!(refused(&engine(&pool, "", ""), &used_token).await);
    assert!(refused(&engine(&pool, "too-short", ""), &used_token).await);
    // An earlier value alone is not a pepper.
    assert!(refused(&engine(&pool, "", EARLIER), &used_token).await);
    // Another pepper: refused.
    assert!(refused(&engine(&pool, PEPPER, ""), &used_token).await);
    assert_eq!(stored_hash(&pool, &used).await, under_earlier);

    // The earlier value listed: accepted, then stored again under the
    // current one, so the earlier value can be dropped.
    let rotating = engine(&pool, PEPPER, EARLIER);
    assert_eq!(rotating.find_agent(&used_token).await.unwrap().id, used);
    let under_current = CredentialHasher::new(PEPPER, "").hash(&used_token).unwrap();
    eventually("the rehash under the current pepper", || async {
        stored_hash(&pool, &used).await == under_current
    })
    .await;

    // The earlier value removed: the credential that was used meanwhile
    // still works, the one that was not has stopped.
    let rotated = engine(&pool, PEPPER, "");
    assert_eq!(rotated.find_agent(&used_token).await.unwrap().id, used);
    assert!(refused(&rotated, &unused_token).await);
    // Put back, it works again: nothing was lost by removing it.
    assert_eq!(rotating.find_agent(&unused_token).await.unwrap().id, unused);

    reset(&pool, p).await;
}

#[tokio::test]
async fn agent_credential_pg_records_use_at_most_once_a_minute() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwac-use-";
    reset(&pool, p).await;
    let (org_id, vault) = (format!("{p}org"), format!("{p}v"));
    org(&pool, &org_id).await;
    workspace(&pool, &vault, &org_id).await;
    let engine = engine(&pool, PEPPER, "");
    let id = format!("{p}a");
    let (tok, _) = token("useagent", SECRET);
    agent(&pool, &id, &vault, &org_id).await;
    credential(&pool, &id, &org_id, &tok, PEPPER).await;
    assert_eq!(last_used_age_secs(&pool, &id).await, None);

    // A refused attempt records nothing.
    assert!(refused(&engine, &token("useagent", OTHER_SECRET).0).await);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(last_used_age_secs(&pool, &id).await, None);

    // The first use is recorded.
    engine.find_agent(&tok).await.expect("the agent");
    eventually("the first use is recorded", || async {
        last_used_age_secs(&pool, &id).await.is_some()
    })
    .await;

    // Within the minute: many uses, no write.
    sqlx::query(
        "UPDATE agent_credentials SET last_used_at = (now() AT TIME ZONE 'utc') - interval '30 seconds' WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    for _ in 0..5 {
        engine.find_agent(&tok).await.expect("the agent");
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let age = last_used_age_secs(&pool, &id).await.expect("a time");
    assert!(age >= 30.0, "written again within the minute: {age}s old");
    // The statement holds the rule by itself too.
    assert!(!db::touch_agent_credential(&pool, &id).await.unwrap());
    let age = last_used_age_secs(&pool, &id).await.expect("a time");
    assert!(age >= 30.0, "the statement wrote within the minute: {age}s");

    // Past the minute: the next use is recorded.
    sqlx::query(
        "UPDATE agent_credentials SET last_used_at = (now() AT TIME ZONE 'utc') - interval '2 minutes' WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    engine.find_agent(&tok).await.expect("the agent");
    eventually("the use after a minute is recorded", || async {
        last_used_age_secs(&pool, &id)
            .await
            .is_some_and(|age| age < 30.0)
    })
    .await;
    // And the statement writes once, then not again.
    sqlx::query(
        "UPDATE agent_credentials SET last_used_at = (now() AT TIME ZONE 'utc') - interval '2 minutes' WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    assert!(db::touch_agent_credential(&pool, &id).await.unwrap());
    assert!(!db::touch_agent_credential(&pool, &id).await.unwrap());

    reset(&pool, p).await;
}

/// A token of any other family, an old agent token included, is refused
/// before any lookup, even while an agent with a live credential exists.
#[tokio::test]
async fn agent_credential_pg_refuses_every_other_family() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwac-fam-";
    reset(&pool, p).await;
    let (org_id, vault) = (format!("{p}org"), format!("{p}v"));
    org(&pool, &org_id).await;
    workspace(&pool, &vault, &org_id).await;
    let engine = engine(&pool, PEPPER, "");

    let live = format!("{p}live");
    let (live_token, _) = token("famlive", SECRET);
    agent(&pool, &live, &vault, &org_id).await;
    credential(&pool, &live, &org_id, &live_token, PEPPER).await;
    // Positive control: the credential resolves.
    assert_eq!(engine.find_agent(&live_token).await.unwrap().id, live);

    let hex = "ab".repeat(32);
    for (name, other) in [
        ("key", format!("oc_key_famkeyaaaaaa_{SECRET}")),
        ("connect", format!("oc_connect_famconnectaa_{SECRET}")),
        ("oldkey", format!("oc_{hex}")),
        ("oldorg", format!("oc_org_{hex}")),
        ("aoc", format!("aoc_{live}")),
        ("oat", format!("oat_{live}")),
        ("bare", format!("{p}no-prefix-token")),
    ] {
        assert!(
            refused(&engine, &other).await,
            "a {name} token was accepted"
        );
    }

    reset(&pool, p).await;
}

//! An agent session's `oc_agent_` token on the proxy, against REAL
//! PostgreSQL: the lookup by token id, the hash compare, the expiry, the
//! end, the starter (a person, a machine identity, a person's device),
//! the vault's profile link, the pepper and its earlier
//! values, the last-used write, and the rule that a token of one family is
//! never compared with another family's rows.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy session_pg

use std::sync::Arc;
use std::time::Duration;

use sqlx::PgPool;

use context::credentials::CredentialHasher;

use crate::connect::{live_session_by_id, ConnectError, PolicyEngineExt};
use crate::test_support::{
    identity, lists, org, person, reset_sessions, session_started_by_identity, session_with_token,
    starter_of, test_pool, vault_profile, vault_profile_id, workspace, IdentityOwner, Listed,
};

const PEPPER: &str = "session-pg-test-pepper-0123456789abcdefghijklmn";
const EARLIER: &str = "session-pg-test-earlier-0123456789abcdefghijklm";
const SECRET: &str = "0000000000000000000000000000000000000000000";
const OTHER_SECRET: &str = "1111111111111111111111111111111111111111111";

async fn reset(pool: &PgPool, p: &str) {
    reset_sessions(pool, p).await;
    let like = format!("{p}%");
    for sql in [
        "DELETE FROM external_sources WHERE id LIKE $1",
        "DELETE FROM secrets WHERE id LIKE $1",
        "DELETE FROM access_profile_vaults WHERE vault_id LIKE $1",
        "DELETE FROM access_profiles WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

/// An organization and a vault with its profile.
async fn world(pool: &PgPool, p: &str) -> (String, String) {
    let (org_id, vault) = (format!("{p}org"), format!("{p}v"));
    org(pool, &org_id).await;
    workspace(pool, &vault, &org_id).await;
    vault_profile(pool, &vault, &org_id).await;
    (org_id, vault)
}

/// A token whose id is `tag` padded to 12 characters of the id alphabet.
fn token(tag: &str, secret: &str) -> (String, String) {
    let id = format!("{tag:a<12}");
    assert_eq!(id.len(), 12, "tag too long: {tag}");
    (format!("oc_agent_{id}_{secret}"), id)
}

/// A live session `id` on `vault` with `token`, hashed under `pepper`,
/// started by its own person, an owner in the organization.
async fn session(pool: &PgPool, id: &str, vault: &str, org_id: &str, token: &str, pepper: &str) {
    person(pool, &starter_of(id), org_id).await;
    session_with_token(pool, id, vault, org_id, token, pepper).await;
}

fn engine(pool: &PgPool, current: &str, old: &str) -> context::PolicyEngine {
    let mut engine = context::PolicyEngine::test_with_pool(pool.clone(), Duration::from_secs(1));
    engine.credentials = Arc::new(CredentialHasher::new(current, old));
    engine
}

async fn refused(engine: &context::PolicyEngine, token: &str) -> bool {
    matches!(
        engine.find_session(token).await,
        Err(ConnectError::InvalidToken
            | ConnectError::StoppedSession
            | ConnectError::PausedSession,)
    )
}

async fn by_id_row(pool: &PgPool, org_id: &str, session_id: &str) -> db::SessionRow {
    live_session_by_id(pool, org_id, session_id)
        .await
        .unwrap()
        .expect("the session")
}

/// The id [`live_session_by_id`] finds, if any.
async fn by_id(pool: &PgPool, org_id: &str, session_id: &str) -> Option<String> {
    live_session_by_id(pool, org_id, session_id)
        .await
        .unwrap()
        .map(|session| session.id)
}

async fn exec(pool: &PgPool, sql: &str, binds: &[&str]) {
    let mut query = sqlx::query(sql);
    for bind in binds {
        query = query.bind(*bind);
    }
    query.execute(pool).await.unwrap();
}

async fn last_used_age_secs(pool: &PgPool, id: &str) -> Option<f64> {
    let (age,): (Option<f64>,) = sqlx::query_as(
        "SELECT extract(epoch FROM ((now() AT TIME ZONE 'utc') - last_used_at))::float8
         FROM agent_sessions WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    age
}

async fn stored_hash(pool: &PgPool, id: &str) -> String {
    let (hash,): (String,) = sqlx::query_as("SELECT secret_hash FROM agent_sessions WHERE id = $1")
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

/// The mark of an unclaimed organization rides with its session, on both
/// lookups and into the resolved connect, as the moment the account ends.
/// An organization a person has carries none.
#[tokio::test]
async fn session_pg_carries_its_organizations_unclaimed_mark() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwse-unc-";
    reset(&pool, p).await;
    let (org_id, vault) = world(&pool, p).await;
    let engine = engine(&pool, PEPPER, "");
    let id = format!("{p}s");
    let (session_token, _) = token("uncmark", SECRET);
    session(&pool, &id, &vault, &org_id, &session_token, PEPPER).await;
    let marks = || async {
        let by_token = engine.find_session(&session_token).await.expect("by token");
        let by_id = by_id_row(&pool, &org_id, &id).await;
        let connect = engine
            .resolve_naming(&by_id, "api.example.test", &[])
            .await
            .expect("the resolve");
        [
            by_token.unclaimed_until_ms,
            by_id.unclaimed_until_ms,
            connect.unclaimed_until_ms,
        ]
    };

    assert_eq!(marks().await, [None; 3]);

    // 22 Dec 2026, 10:00 UTC, as the API writes it.
    exec(
        &pool,
        "UPDATE organizations SET unclaimed_until = '2026-12-22 10:00:00' WHERE id = $1",
        &[&org_id],
    )
    .await;
    assert_eq!(marks().await, [Some(1_797_933_600_000); 3]);
}

#[tokio::test]
async fn session_pg_is_checked_by_id_hash_expiry_and_end() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwse-chk-";
    reset(&pool, p).await;
    let (org_id, vault) = world(&pool, p).await;
    let engine = engine(&pool, PEPPER, "");

    // A live session resolves, and carries its token's id, its vault, its
    // starter and its vault's profile.
    let live = format!("{p}live");
    let (live_token, live_id) = token("chklive", SECRET);
    session(&pool, &live, &vault, &org_id, &live_token, PEPPER).await;
    let found = engine.find_session(&live_token).await.expect("the session");
    assert_eq!(found.id, live);
    assert_eq!(found.workspace_id, vault);
    assert_eq!(found.organization_id, org_id);
    assert_eq!(found.token_id, live_id);
    assert_eq!(found.expires_at_ms, None);
    assert_eq!(
        found.starter,
        db::Starter::Person {
            user_id: starter_of(&live)
        }
    );
    assert_eq!(
        found.access(),
        db::SessionAccess::Profile(vault_profile_id(&vault))
    );

    // The same id with another secret: the hash decides, not the id.
    let (wrong_secret, _) = token("chklive", OTHER_SECRET);
    assert!(refused(&engine, &wrong_secret).await);
    // An id nobody has.
    assert!(refused(&engine, &token("chknone", SECRET).0).await);

    // Expiry: ahead is accepted and carried, past is refused.
    let ahead = format!("{p}ahead");
    let (ahead_token, _) = token("chkahead", SECRET);
    session(&pool, &ahead, &vault, &org_id, &ahead_token, PEPPER).await;
    exec(
        &pool,
        "UPDATE agent_sessions SET expires_at = (now() AT TIME ZONE 'utc') + interval '1 hour' WHERE id = $1",
        &[&ahead],
    )
    .await;
    let expires = engine
        .find_session(&ahead_token)
        .await
        .expect("not yet expired")
        .expires_at_ms
        .expect("an expiry");
    let in_an_hour = context::credentials::now_ms() + 3_600_000;
    assert!(
        (expires - in_an_hour).abs() < 60_000,
        "expiry {expires} is not about an hour ahead of {in_an_hour}: the column is read in another time zone"
    );
    exec(
        &pool,
        "UPDATE agent_sessions SET expires_at = (now() AT TIME ZONE 'utc') - interval '1 second' WHERE id = $1",
        &[&ahead],
    )
    .await;
    assert!(refused(&engine, &ahead_token).await);

    // Ended: the row stays, and finds nothing, whatever its expiry says.
    let ended = format!("{p}ended");
    let (ended_token, _) = token("chkended", SECRET);
    session(&pool, &ended, &vault, &org_id, &ended_token, PEPPER).await;
    assert_eq!(engine.find_session(&ended_token).await.unwrap().id, ended);
    exec(
        &pool,
        "UPDATE agent_sessions SET ended_at = (now() AT TIME ZONE 'utc') WHERE id = $1",
        &[&ended],
    )
    .await;
    // Its own token is known for what it is: a stopped session's, not a
    // guess. The same id under another secret is a guess, like an id nobody
    // has, first and from memory.
    let (ended_wrong_secret, _) = token("chkended", &SECRET.replace('0', "1"));
    let (nobodys, _) = token("chknobody", SECRET);
    // A session that ran out is remembered too: a hundred calls cost one
    // lookup. Shown by moving its end forward behind the gateway's back: the
    // calls are still refused, so none of them asked the database. Then the
    // vault's flush, which the API sends when it gives a session more time,
    // forgets it and the next call works.
    let run_out = format!("{p}runout");
    let (run_out_token, _) = token("chkrunout", SECRET);
    session(&pool, &run_out, &vault, &org_id, &run_out_token, PEPPER).await;
    let set_end = |interval: &'static str| {
        let (pool, id) = (pool.clone(), run_out.clone());
        async move {
            exec(
                &pool,
                &format!(
                    "UPDATE agent_sessions SET expires_at = (now() AT TIME ZONE 'utc') {interval} WHERE id = $1"
                ),
                &[id.as_str()],
            )
            .await;
        }
    };
    // No other test may flush the memory while this one counts on it.
    let memory = crate::connect::STOPPED_SESSIONS_IN_A_TEST.lock().await;
    set_end("- interval '1 minute'").await;
    assert!(matches!(
        engine.find_session(&run_out_token).await,
        Err(ConnectError::StoppedSession)
    ));
    set_end("+ interval '1 hour'").await;
    for _ in 0..100 {
        assert!(matches!(
            engine.find_session(&run_out_token).await,
            Err(ConnectError::StoppedSession)
        ));
    }
    // Another vault's flush leaves it remembered.
    crate::connect::forget_stopped_sessions_of(&format!("{vault}-another"));
    assert!(matches!(
        engine.find_session(&run_out_token).await,
        Err(ConnectError::StoppedSession)
    ));
    crate::connect::forget_stopped_sessions_of(&vault);
    drop(memory);
    assert_eq!(
        engine.find_session(&run_out_token).await.unwrap().id,
        run_out
    );

    for _ in 0..2 {
        assert!(matches!(
            engine.find_session(&ended_token).await,
            Err(ConnectError::StoppedSession)
        ));
        for guess in [&ended_wrong_secret, &nobodys] {
            assert!(matches!(
                engine.find_session(guess).await,
                Err(ConnectError::InvalidToken)
            ));
        }
    }
    assert!(
        db::find_session_by_id_in_organization(&pool, &org_id, &ended)
            .await
            .unwrap()
            .is_none(),
        "an ended session is found by its id"
    );

    // By id, a session is found in its own organization only.
    let other_org = format!("{p}org-other");
    org(&pool, &other_org).await;
    assert!(
        db::find_session_by_id_in_organization(&pool, &org_id, &live)
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        db::find_session_by_id_in_organization(&pool, &other_org, &live)
            .await
            .unwrap()
            .is_none(),
        "a session was found through another organization"
    );

    // A stored hash that is not a hash never matches anything.
    exec(
        &pool,
        "UPDATE agent_sessions SET secret_hash = $2 WHERE id = $1",
        &[&live, &live_token],
    )
    .await;
    assert!(refused(&engine, &live_token).await);

    reset(&pool, p).await;
}

/// A session a person started works only while that person may use its vault.
#[tokio::test]
async fn session_pg_resolves_only_while_its_starter_may_use_the_vault() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwse-who-";
    reset(&pool, p).await;
    let (org_id, vault) = world(&pool, p).await;
    let engine = engine(&pool, PEPPER, "");
    let id = format!("{p}s");
    let (tok, _) = token("whosession", SECRET);
    session(&pool, &id, &vault, &org_id, &tok, PEPPER).await;
    let starter = starter_of(&id);
    assert!(engine.find_session(&tok).await.is_ok());

    exec(
        &pool,
        "UPDATE organization_members SET status = 'suspended'
         WHERE organization_id = $1 AND user_id = $2",
        &[&org_id, &starter],
    )
    .await;
    assert!(refused(&engine, &tok).await, "a suspended starter");
    // Paused, not over: nobody ended it, and it works again when the
    // person can use the vault. The two lookups say so in their own types.
    assert!(matches!(
        engine.find_session(&tok).await,
        Err(ConnectError::PausedSession)
    ));
    assert!(matches!(
        crate::connect::session_now(&pool, &org_id, &id).await,
        Ok(crate::connect::SessionNow::Paused)
    ));
    exec(
        &pool,
        "UPDATE organization_members SET status = 'active'
         WHERE organization_id = $1 AND user_id = $2",
        &[&org_id, &starter],
    )
    .await;
    assert!(engine.find_session(&tok).await.is_ok(), "the starter back");
    exec(
        &pool,
        "UPDATE organization_members SET status = 'suspended'
         WHERE organization_id = $1 AND user_id = $2",
        &[&org_id, &starter],
    )
    .await;
    // The lookup by id, the API's check, answers the same way.
    assert!(
        by_id(&pool, &org_id, &id).await.is_none(),
        "a suspended starter, by id"
    );

    exec(
        &pool,
        "DELETE FROM organization_members WHERE organization_id = $1 AND user_id = $2",
        &[&org_id, &starter],
    )
    .await;
    assert!(refused(&engine, &tok).await, "a starter who left");
    assert!(
        by_id(&pool, &org_id, &id).await.is_none(),
        "a starter who left, by id"
    );

    // A member of another organization only is not a member of this one.
    let other_org = format!("{p}org-other");
    org(&pool, &other_org).await;
    person(&pool, &starter, &other_org).await;
    assert!(refused(&engine, &tok).await, "a member elsewhere only");

    // Back as a member: it works again.
    person(&pool, &starter, &org_id).await;
    assert!(engine.find_session(&tok).await.is_ok());
    assert_eq!(by_id(&pool, &org_id, &id).await.as_deref(), Some(&*id));
    // By id through another organization, it is not there.
    assert!(by_id(&pool, &other_org, &id).await.is_none());

    // No starter at all: found by nothing. Deleting the person leaves the
    // row with no starter, which is the same.
    exec(
        &pool,
        "UPDATE agent_sessions SET started_by_user_id = NULL WHERE id = $1",
        &[&id],
    )
    .await;
    assert!(refused(&engine, &tok).await, "a session with no starter");
    assert!(
        db::find_session_by_id_in_organization(&pool, &org_id, &id)
            .await
            .unwrap()
            .is_none(),
        "a session with no starter is found by its id"
    );

    reset(&pool, p).await;
}

/// Live on both lookups: by its token and by its id.
async fn assert_live(engine: &context::PolicyEngine, org_id: &str, id: &str, tok: &str, why: &str) {
    assert!(engine.find_session(tok).await.is_ok(), "{why}, by token");
    assert_eq!(
        by_id(&engine.pool, org_id, id).await.as_deref(),
        Some(id),
        "{why}, by id"
    );
}

/// Paused on both lookups: found, not over, and its starter may not use the
/// vault now. Each lookup says so in its own type.
async fn assert_paused(
    engine: &context::PolicyEngine,
    org_id: &str,
    id: &str,
    tok: &str,
    why: &str,
) {
    assert!(
        matches!(
            engine.find_session(tok).await,
            Err(ConnectError::PausedSession)
        ),
        "{why}, by token"
    );
    assert!(
        matches!(
            crate::connect::session_now(&engine.pool, org_id, id).await,
            Ok(crate::connect::SessionNow::Paused)
        ),
        "{why}, by id"
    );
}

/// Found by neither lookup, so no rule is even asked: the proxy refuses the
/// token as a stopped session's.
async fn assert_not_found(
    engine: &context::PolicyEngine,
    org_id: &str,
    id: &str,
    tok: &str,
    why: &str,
) {
    assert!(
        matches!(
            engine.find_session(tok).await,
            Err(ConnectError::StoppedSession)
        ),
        "{why}, by token"
    );
    assert!(
        db::find_session_by_id_in_organization(&engine.pool, org_id, id)
            .await
            .unwrap()
            .is_none(),
        "{why}, by id"
    );
}

/// A session a machine identity started works while that identity is on.
/// Paused is paused, and the same session works again when it is turned on.
/// An identity that is deleted, of another organization or of another vault
/// is no starter: its session is found by nothing.
#[tokio::test]
async fn session_pg_of_a_vaults_identity_works_while_the_identity_is_on() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwse-vid-";
    reset(&pool, p).await;
    let (org_id, vault) = world(&pool, p).await;
    let engine = engine(&pool, PEPPER, "");
    // One identity and one session per case: a session found by nothing is
    // remembered as stopped for some seconds, by its token.
    let started = |tag: &'static str| {
        let (pool, org_id, vault) = (pool.clone(), org_id.clone(), vault.clone());
        async move {
            let (identity_id, id) = (format!("{p}i-{tag}"), format!("{p}s-{tag}"));
            let (tok, _) = token(&format!("vid{tag}"), SECRET);
            identity(&pool, &identity_id, &org_id, IdentityOwner::Vault(&vault)).await;
            session_started_by_identity(&pool, &id, &vault, &org_id, &identity_id, &tok, PEPPER)
                .await;
            (identity_id, id, tok)
        }
    };

    let (identity_id, id, tok) = started("on").await;
    let found = engine.find_session(&tok).await.expect("the session");
    assert_eq!(
        found.starter,
        db::Starter::Machine {
            identity_id: identity_id.clone(),
            paused: false
        }
    );
    assert_live(&engine, &org_id, &id, &tok, "an identity that is on").await;
    // No person is behind it: the organization has no member at all.
    let (members,): (i64,) =
        sqlx::query_as("SELECT count(*) FROM organization_members WHERE organization_id = $1")
            .bind(&org_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(members, 0);

    exec(
        &pool,
        "UPDATE identities SET disabled_at = (now() AT TIME ZONE 'utc') WHERE id = $1",
        &[&identity_id],
    )
    .await;
    assert_paused(&engine, &org_id, &id, &tok, "a paused identity").await;
    exec(
        &pool,
        "UPDATE identities SET disabled_at = NULL WHERE id = $1",
        &[&identity_id],
    )
    .await;
    assert_live(&engine, &org_id, &id, &tok, "the identity turned on again").await;

    // Deleted: the row stays, and starts nothing.
    let (identity_id, id, tok) = started("del").await;
    assert_live(&engine, &org_id, &id, &tok, "before the delete").await;
    exec(
        &pool,
        "UPDATE identities SET deleted_at = (now() AT TIME ZONE 'utc') WHERE id = $1",
        &[&identity_id],
    )
    .await;
    assert_not_found(&engine, &org_id, &id, &tok, "a deleted identity").await;

    // An identity of another vault of the same organization.
    let other_vault = format!("{p}v-other");
    workspace(&pool, &other_vault, &org_id).await;
    vault_profile(&pool, &other_vault, &org_id).await;
    let (identity_id, id, tok) = started("vlt").await;
    exec(
        &pool,
        "UPDATE identities SET vault_id = $2 WHERE id = $1",
        &[&identity_id, &other_vault],
    )
    .await;
    assert_not_found(&engine, &org_id, &id, &tok, "another vault's machine").await;

    // An identity of another organization, on a vault of its own there.
    let (other_org, foreign_vault) = (format!("{p}org-other"), format!("{p}v-foreign"));
    org(&pool, &other_org).await;
    workspace(&pool, &foreign_vault, &other_org).await;
    let (identity_id, id, tok) = started("org").await;
    exec(
        &pool,
        "UPDATE identities SET organization_id = $2, vault_id = $3 WHERE id = $1",
        &[&identity_id, &other_org, &foreign_vault],
    )
    .await;
    assert_not_found(
        &engine,
        &org_id,
        &id,
        &tok,
        "another organization's identity",
    )
    .await;

    reset(&pool, p).await;
}

/// A session a person's device started works while the device is not
/// paused and its person may use the vault now. The person is read from
/// the identity on every lookup, never from the session. A device is
/// paused only by data from before devices could no longer be paused.
#[tokio::test]
async fn session_pg_of_a_device_works_while_it_is_on_and_its_person_may_use_the_vault() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwse-dev-";
    reset(&pool, p).await;
    let (org_id, vault) = world(&pool, p).await;
    let engine = engine(&pool, PEPPER, "");
    let started = |tag: &'static str| {
        let (pool, org_id, vault) = (pool.clone(), org_id.clone(), vault.clone());
        async move {
            let (owner, identity_id, id) = (
                format!("{p}u-{tag}"),
                format!("{p}i-{tag}"),
                format!("{p}s-{tag}"),
            );
            let (tok, _) = token(&format!("dev{tag}"), SECRET);
            person(&pool, &owner, &org_id).await;
            identity(&pool, &identity_id, &org_id, IdentityOwner::Person(&owner)).await;
            session_started_by_identity(&pool, &id, &vault, &org_id, &identity_id, &tok, PEPPER)
                .await;
            (owner, identity_id, id, tok)
        }
    };

    let (owner, identity_id, id, tok) = started("on").await;
    let found = engine.find_session(&tok).await.expect("the session");
    assert_eq!(
        found.starter,
        db::Starter::Device {
            identity_id: identity_id.clone(),
            user_id: owner.clone(),
            paused: false
        }
    );
    assert_live(&engine, &org_id, &id, &tok, "a device that is on").await;

    // The device itself is paused.
    exec(
        &pool,
        "UPDATE identities SET disabled_at = (now() AT TIME ZONE 'utc') WHERE id = $1",
        &[&identity_id],
    )
    .await;
    assert_paused(&engine, &org_id, &id, &tok, "a paused device").await;
    exec(
        &pool,
        "UPDATE identities SET disabled_at = NULL WHERE id = $1",
        &[&identity_id],
    )
    .await;
    assert_live(&engine, &org_id, &id, &tok, "the device on again").await;

    // Its person is suspended, then active again.
    for (status, live) in [("suspended", false), ("active", true)] {
        exec(
            &pool,
            "UPDATE organization_members SET status = $3
             WHERE organization_id = $1 AND user_id = $2",
            &[&org_id, &owner, status],
        )
        .await;
        if live {
            assert_live(&engine, &org_id, &id, &tok, "its person active again").await;
        } else {
            assert_paused(&engine, &org_id, &id, &tok, "its person suspended").await;
        }
    }

    // Its person is no member any more, then a member again.
    exec(
        &pool,
        "DELETE FROM organization_members WHERE organization_id = $1 AND user_id = $2",
        &[&org_id, &owner],
    )
    .await;
    assert_paused(&engine, &org_id, &id, &tok, "its person left").await;
    person(&pool, &owner, &org_id).await;
    assert_live(&engine, &org_id, &id, &tok, "its person back").await;

    // A device of another organization: the same person, a member there.
    let other_org = format!("{p}org-other");
    org(&pool, &other_org).await;
    let (owner, identity_id, id, tok) = started("org").await;
    person(&pool, &owner, &other_org).await;
    exec(
        &pool,
        "UPDATE identities SET organization_id = $2 WHERE id = $1",
        &[&identity_id, &other_org],
    )
    .await;
    assert_not_found(&engine, &org_id, &id, &tok, "another organization's device").await;

    // Deleted: the row stays, and starts nothing.
    let (_, identity_id, id, tok) = started("del").await;
    exec(
        &pool,
        "UPDATE identities SET deleted_at = (now() AT TIME ZONE 'utc') WHERE id = $1",
        &[&identity_id],
    )
    .await;
    assert_not_found(&engine, &org_id, &id, &tok, "a deleted device").await;

    // Its person's account is gone, and the device with it.
    let (owner, _, id, tok) = started("acct").await;
    exec(
        &pool,
        "DELETE FROM organization_members WHERE organization_id = $1 AND user_id = $2",
        &[&org_id, &owner],
    )
    .await;
    exec(&pool, "DELETE FROM users WHERE id = $1", &[&owner]).await;
    assert_not_found(&engine, &org_id, &id, &tok, "a deleted account").await;

    reset(&pool, p).await;
}

/// The profile is the vault's: with no link the session is refused like an
/// unknown token. A link to a profile of another organization cannot be
/// seeded: the link's foreign keys tie it, its profile and its vault to one
/// organization.
#[tokio::test]
async fn session_pg_needs_its_vaults_profile() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwse-prof-";
    reset(&pool, p).await;
    let (org_id, vault) = world(&pool, p).await;
    let engine = engine(&pool, PEPPER, "");
    let id = format!("{p}s");
    let (tok, _) = token("profsession", SECRET);
    session(&pool, &id, &vault, &org_id, &tok, PEPPER).await;
    assert!(engine.find_session(&tok).await.is_ok());

    // The link gone.
    exec(
        &pool,
        "DELETE FROM access_profile_vaults WHERE vault_id = $1",
        &[&vault],
    )
    .await;
    assert!(refused(&engine, &tok).await, "a vault with no profile link");
    // The lookup by id (the watch of an open connection, a held call, the
    // API's check) answers what a CONNECT does: over.
    assert!(matches!(
        crate::connect::session_now(&pool, &org_id, &id).await,
        Ok(crate::connect::SessionNow::Over)
    ));
    assert_eq!(by_id(&pool, &org_id, &id).await, None);
    let row = db::find_session_by_id_in_organization(&pool, &org_id, &id)
        .await
        .unwrap()
        .expect("the row is still read");
    assert_eq!(
        row.access(),
        db::SessionAccess::Broken(db::BrokenLink::VaultLinkGone)
    );

    // Back: it works again.
    vault_profile(&pool, &vault, &org_id).await;
    assert!(engine.find_session(&tok).await.is_ok());

    // The profile itself deleted: its link goes with it, and the session
    // is refused the same way.
    exec(
        &pool,
        "DELETE FROM access_profiles WHERE id = $1",
        &[&vault_profile_id(&vault)],
    )
    .await;
    assert!(
        refused(&engine, &tok).await,
        "a vault whose profile is gone"
    );

    reset(&pool, p).await;
}

/// A session's list is read inside its organization and its vault: its own
/// rows only, and a secret manager only when it is the vault's own.
#[tokio::test]
async fn session_pg_reads_its_own_list_only() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwse-list-";
    reset(&pool, p).await;
    let (org_id, vault) = world(&pool, p).await;
    let other_vault = format!("{p}v-other");
    workspace(&pool, &other_vault, &org_id).await;
    let (mine, other) = (format!("{p}mine"), format!("{p}other"));
    session(
        &pool,
        &mine,
        &vault,
        &org_id,
        &token("listmine", SECRET).0,
        PEPPER,
    )
    .await;
    session(
        &pool,
        &other,
        &vault,
        &org_id,
        &token("listother", SECRET).0,
        PEPPER,
    )
    .await;
    let (sec_mine, sec_other) = (format!("{p}sec-mine"), format!("{p}sec-other"));
    for id in [&sec_mine, &sec_other] {
        exec(
            &pool,
            "INSERT INTO secrets
               (id, scope, vault_id, name, type, encrypted_value, host_pattern, updated_at)
             VALUES ($1, 'workspace', $2, $1, 'generic', 'x', 'api.list.test', now())",
            &[id, &vault],
        )
        .await;
    }
    let source = format!("{p}src");
    exec(
        &pool,
        "INSERT INTO external_sources (id, provider, status, vault_id, updated_at)
         VALUES ($1, 'bitwarden', 'paired', $2, now())",
        &[&source, &vault],
    )
    .await;
    let read = |session_id: String| {
        let (pool, org_id) = (pool.clone(), org_id.clone());
        async move {
            db::find_session_services(&pool, &org_id, &session_id)
                .await
                .unwrap()
        }
    };

    // Nothing listed: nothing, the fail-closed default.
    assert_eq!(read(mine.clone()).await, db::SessionServices::default());

    lists(&pool, &mine, &org_id, Listed::Secret(&sec_mine)).await;
    // A secret manager listed by an earlier build reads as nothing: its
    // values reach a session only through the vault's own keys.
    lists(&pool, &mine, &org_id, Listed::Source(&source)).await;
    lists(&pool, &other, &org_id, Listed::Secret(&sec_other)).await;

    let services = read(mine.clone()).await;
    assert_eq!(
        services.secret_ids.iter().collect::<Vec<_>>(),
        vec![&sec_mine],
        "the other session's key is not on this list"
    );
    assert!(services.app_connection_ids.is_empty());
    // Asked through another organization, the list is empty.
    let other_org = format!("{p}org-other");
    org(&pool, &other_org).await;
    assert_eq!(
        db::find_session_services(&pool, &other_org, &mine)
            .await
            .unwrap(),
        db::SessionServices::default()
    );

    reset(&pool, p).await;
}

#[tokio::test]
async fn session_pg_needs_the_pepper_it_was_hashed_with() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwse-pep-";
    reset(&pool, p).await;
    let (org_id, vault) = world(&pool, p).await;

    // Two sessions hashed under the earlier pepper.
    let (used, unused) = (format!("{p}used"), format!("{p}unused"));
    let (used_token, _) = token("pepused", SECRET);
    let (unused_token, _) = token("pepunused", SECRET);
    for (id, tok) in [(&used, &used_token), (&unused, &unused_token)] {
        session(&pool, id, &vault, &org_id, tok, EARLIER).await;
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

    // The fence is in the statement: the same id and old hash named under
    // another organization store nothing.
    assert!(!db::rehash_session_token(
        &pool,
        "another-organization",
        &used,
        &under_earlier,
        "a-hash-from-elsewhere",
    )
    .await
    .unwrap());
    assert_eq!(stored_hash(&pool, &used).await, under_earlier);

    // The earlier value listed: accepted, then stored again under the
    // current one, so the earlier value can be dropped.
    let rotating = engine(&pool, PEPPER, EARLIER);
    assert_eq!(rotating.find_session(&used_token).await.unwrap().id, used);
    let under_current = CredentialHasher::new(PEPPER, "").hash(&used_token).unwrap();
    eventually("the rehash under the current pepper", || async {
        stored_hash(&pool, &used).await == under_current
    })
    .await;

    // The earlier value removed: the session that was used meanwhile
    // still works, the one that was not has stopped.
    let rotated = engine(&pool, PEPPER, "");
    assert_eq!(rotated.find_session(&used_token).await.unwrap().id, used);
    assert!(refused(&rotated, &unused_token).await);
    // Put back, it works again: nothing was lost by removing it.
    assert_eq!(
        rotating.find_session(&unused_token).await.unwrap().id,
        unused
    );

    reset(&pool, p).await;
}

#[tokio::test]
async fn session_pg_records_use_at_most_once_a_minute() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwse-use-";
    reset(&pool, p).await;
    let (org_id, vault) = world(&pool, p).await;
    let engine = engine(&pool, PEPPER, "");
    let id = format!("{p}s");
    let (tok, _) = token("lastused", SECRET);
    session(&pool, &id, &vault, &org_id, &tok, PEPPER).await;
    assert_eq!(last_used_age_secs(&pool, &id).await, None);

    // A refused attempt records nothing.
    assert!(refused(&engine, &token("lastused", OTHER_SECRET).0).await);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(last_used_age_secs(&pool, &id).await, None);

    // The first use is recorded.
    engine.find_session(&tok).await.expect("the session");
    eventually("the first use is recorded", || async {
        last_used_age_secs(&pool, &id).await.is_some()
    })
    .await;

    // Within the minute: many uses, no write.
    sqlx::query(
        "UPDATE agent_sessions SET last_used_at = (now() AT TIME ZONE 'utc') - interval '30 seconds' WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    for _ in 0..5 {
        engine.find_session(&tok).await.expect("the session");
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    let age = last_used_age_secs(&pool, &id).await.expect("a time");
    assert!(age >= 30.0, "written again within the minute: {age}s old");
    // The statement holds the rule by itself too.
    assert!(!db::touch_session(&pool, &org_id, &id).await.unwrap());
    let age = last_used_age_secs(&pool, &id).await.expect("a time");
    assert!(age >= 30.0, "the statement wrote within the minute: {age}s");

    // Past the minute: the next use is recorded.
    sqlx::query(
        "UPDATE agent_sessions SET last_used_at = (now() AT TIME ZONE 'utc') - interval '2 minutes' WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    engine.find_session(&tok).await.expect("the session");
    eventually("the use after a minute is recorded", || async {
        last_used_age_secs(&pool, &id)
            .await
            .is_some_and(|age| age < 30.0)
    })
    .await;
    // And the statement writes once, then not again.
    sqlx::query(
        "UPDATE agent_sessions SET last_used_at = (now() AT TIME ZONE 'utc') - interval '2 minutes' WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    assert!(db::touch_session(&pool, &org_id, &id).await.unwrap());
    assert!(!db::touch_session(&pool, &org_id, &id).await.unwrap());
    // The fence is in the statement: the same id named under another
    // organization writes nothing, however stale the time is.
    sqlx::query(
        "UPDATE agent_sessions SET last_used_at = (now() AT TIME ZONE 'utc') - interval '2 minutes' WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    assert!(!db::touch_session(&pool, "another-organization", &id)
        .await
        .unwrap());

    reset(&pool, p).await;
}

/// A token of any other family is refused, even while a live session
/// exists: a poll token, an API key old or new, the connect token this
/// gateway no longer knows, and a string with no family at all.
#[tokio::test]
async fn session_pg_refuses_every_other_family() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwse-fam-";
    reset(&pool, p).await;
    let (org_id, vault) = world(&pool, p).await;
    let engine = engine(&pool, PEPPER, "");

    let live = format!("{p}live");
    let (live_token, _) = token("famlive", SECRET);
    session(&pool, &live, &vault, &org_id, &live_token, PEPPER).await;
    // Positive control: the session's own token resolves.
    assert_eq!(engine.find_session(&live_token).await.unwrap().id, live);

    let hex = "ab".repeat(32);
    for (name, other) in [
        ("key", format!("oc_key_famkeyaaaaaa_{SECRET}")),
        // The id of the live session inside an auth key's prefix.
        ("auth key", format!("oc_auth_famliveaaaaa_{SECRET}")),
        // And inside a device key's.
        ("device key", format!("oc_device_famliveaaaaa_{SECRET}")),
        ("poll", format!("oc_poll_famliveaaaaa_{SECRET}")),
        ("connect", format!("oc_connect_famliveaaaaa_{SECRET}")),
        ("oldkey", format!("oc_{hex}")),
        ("oldorg", format!("oc_org_{hex}")),
        ("no family", format!("not-a-onecli-token_{live}")),
        ("bare", format!("{p}no-prefix-token")),
    ] {
        assert!(
            refused(&engine, &other).await,
            "a {name} token was accepted"
        );
    }

    reset(&pool, p).await;
}

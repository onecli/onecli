//! Never outside the vault, and never outside the session, against REAL
//! PostgreSQL: a session gets only its vault's own secrets and connections,
//! through every selection path, whatever a rule names and whatever its
//! list names, and of those only what it lists. A session whose vault has
//! no profile has no access: its connect is refused.
//!
//! The organization loaders are shown unused by their rows never reaching
//! the response: every organization service here is named by a published
//! rule the session matches, and is on the session's list.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy vault_fence_pg

use sqlx::PgPool;

use crate::connect::{ConnectError, PolicyEngineExt};
use crate::test_support::{
    self, engine_with_pepper, lists, org, reset_sessions, session_row, session_token, tag_of,
    test_pool, workspace, Listed,
};

const P: &str = "gwvo-";
const HOST: &str = "api.vault-fence.test";

/// Each test owns its own id prefix: the two run in parallel on one
/// database, so a shared prefix would let one test's reset delete the
/// other's rows mid-run.
async fn reset(pool: &PgPool, prefix: &str) {
    reset_sessions(pool, prefix).await;
    let like = format!("{prefix}%");
    for sql in [
        "DELETE FROM policy_rule_targets WHERE rule_id LIKE $1",
        "DELETE FROM policy_rule_identities WHERE rule_id LIKE $1",
        "DELETE FROM policy_rules WHERE id LIKE $1",
        "DELETE FROM secrets WHERE id LIKE $1",
        "DELETE FROM app_connections WHERE id LIKE $1",
        "DELETE FROM access_profile_vaults WHERE vault_id LIKE $1",
        "DELETE FROM access_profiles WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

/// A vault's profile, linked to it.
async fn profile(pool: &PgPool, id: &str, org: &str, vault: &str) {
    sqlx::query("INSERT INTO access_profiles (id, organization_id) VALUES ($1, $2)")
        .bind(id)
        .bind(org)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO access_profile_vaults (access_profile_id, vault_id, organization_id)
         VALUES ($1, $2, $3)",
    )
    .bind(id)
    .bind(vault)
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
}

/// A live session on `ws`, with a token ([`token_of`]). It resolves when
/// its vault has a [`profile`].
async fn session(pool: &PgPool, id: &str, ws: &str, org: &str) {
    session_row(pool, id, ws, org).await;
}

/// The token of the session `id`.
fn token_of(id: &str) -> String {
    session_token(&tag_of(id))
}

/// A generic secret on `HOST`: [`test_support::secret`].
async fn secret(engine: &context::PolicyEngine, id: &str, ws: Option<&str>, org: &str) {
    test_support::secret(engine, id, ws, org, HOST).await;
}

/// A connected resend connection: in a vault when `ws` is set, else at the
/// organization's level.
async fn connection(pool: &PgPool, id: &str, ws: Option<&str>, org: &str) {
    sqlx::query(
        "INSERT INTO app_connections
           (id, scope, vault_id, organization_id, provider, status, credentials, updated_at)
         VALUES ($1, $2, $3, $4, 'resend', 'connected', 'x', now())",
    )
    .bind(id)
    .bind(if ws.is_some() {
        "workspace"
    } else {
        "organization"
    })
    .bind(ws)
    .bind(ws.map_or(Some(org), |_| None))
    .execute(pool)
    .await
    .unwrap();
}

/// A published allow rule: [`test_support::rule`] with `allow`.
async fn allow_rule(
    pool: &PgPool,
    id: &str,
    org: &str,
    ws: Option<&str>,
    profile: &str,
    target: (&str, &[(&str, &str)]),
) {
    test_support::rule(pool, id, org, ws, profile, "allow", target).await;
}

/// Whether the connect of `session_id` is refused like an unknown token.
async fn refused(engine: &context::PolicyEngine, session_id: &str) -> bool {
    matches!(
        engine.find_session(&token_of(session_id)).await,
        Err(ConnectError::InvalidToken
            | ConnectError::StoppedSession
            | ConnectError::PausedSession,)
    )
}

/// The ids of the secrets and connections `session_id` would inject on `host`.
async fn reached(
    engine: &context::PolicyEngine,
    session_id: &str,
    host: &str,
) -> (Vec<String>, Vec<String>) {
    let session = engine
        .find_session(&token_of(session_id))
        .await
        .expect("the session resolves");
    let response = engine
        .resolve_naming(&session, host, &[])
        .await
        .expect("resolve");
    let mut secrets: Vec<String> = response
        .injection_rules
        .iter()
        .filter_map(|r| r.secret.as_ref().map(|s| s.id.clone()))
        .collect();
    secrets.sort();
    let mut connections: Vec<String> = response
        .app_connections
        .iter()
        .map(|c| c.id.clone())
        .collect();
    connections.sort();
    (secrets, connections)
}

#[tokio::test]
async fn vault_fence_pg_a_session_never_reaches_outside_its_vault_or_its_list() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool, &format!("{P}s-")).await;
    let engine = engine_with_pepper(&pool, std::time::Duration::from_secs(1));
    let id = |s: &str| format!("{P}s-{s}");
    let o = id("org");
    let (va, vb) = (id("va"), id("vb"));
    org(&pool, &o).await;
    workspace(&pool, &va, &o).await;
    workspace(&pool, &vb, &o).await;
    let (pa, pb) = (id("pa"), id("pb"));
    profile(&pool, &pa, &o, &va).await;
    profile(&pool, &pb, &o, &vb).await;
    // Vault C has no profile: a session on it has no access.
    let vc = id("vc");
    workspace(&pool, &vc, &o).await;
    let (on, none) = (id("on"), id("none"));
    session(&pool, &on, &va, &o).await;
    session(&pool, &none, &vc, &o).await;

    let (sec_a, sec_b, sec_org) = (id("sec-a"), id("sec-b"), id("sec-org"));
    secret(&engine, &sec_a, Some(&va), &o).await;
    secret(&engine, &sec_b, Some(&vb), &o).await;
    secret(&engine, &sec_org, None, &o).await;
    let (conn_a, conn_b, conn_org) = (id("conn-a"), id("conn-b"), id("conn-org"));
    connection(&pool, &conn_a, Some(&va), &o).await;
    connection(&pool, &conn_b, Some(&vb), &o).await;
    connection(&pool, &conn_org, None, &o).await;

    // Rules for the session's profile, on its vault and at the organization:
    // its own services, plus every foreign one, through each selection path.
    {
        let name = |s: &str| id(&format!("p-{s}"));
        // Secret ids: own, another vault's (planted on A), the organization's.
        allow_rule(
            &pool,
            &name("sid-a"),
            &o,
            Some(&va),
            &pa,
            ("secret", &[("secret_id", &sec_a)]),
        )
        .await;
        allow_rule(
            &pool,
            &name("sid-b"),
            &o,
            Some(&va),
            &pa,
            ("secret", &[("secret_id", &sec_b)]),
        )
        .await;
        allow_rule(
            &pool,
            &name("sid-org"),
            &o,
            None,
            &pa,
            ("secret", &[("secret_id", &sec_org)]),
        )
        .await;
        // Secret level: the organization's level.
        allow_rule(
            &pool,
            &name("sscope-org"),
            &o,
            None,
            &pa,
            ("secret", &[("secret_scope", "organization")]),
        )
        .await;
        // Connection ids: own, another vault's, the organization's.
        allow_rule(
            &pool,
            &name("cid-a"),
            &o,
            Some(&va),
            &pa,
            ("connection", &[("app_connection_id", &conn_a)]),
        )
        .await;
        allow_rule(
            &pool,
            &name("cid-b"),
            &o,
            Some(&va),
            &pa,
            ("connection", &[("app_connection_id", &conn_b)]),
        )
        .await;
        allow_rule(
            &pool,
            &name("cid-org"),
            &o,
            None,
            &pa,
            ("connection", &[("app_connection_id", &conn_org)]),
        )
        .await;
        // App + level: every resend connection at the organization's level.
        allow_rule(
            &pool,
            &name("app-org"),
            &o,
            None,
            &pa,
            (
                "app",
                &[
                    ("app_provider", "resend"),
                    ("app_connection_scope", "organization"),
                ],
            ),
        )
        .await;
    }

    // A second key and connection of the vault's own, picked by a rule like
    // the first, that the session will not list.
    let (sec_a2, conn_a2) = (id("sec-a2"), id("conn-a2"));
    secret(&engine, &sec_a2, Some(&va), &o).await;
    connection(&pool, &conn_a2, Some(&va), &o).await;
    allow_rule(
        &pool,
        &id("p-sid-a2"),
        &o,
        Some(&va),
        &pa,
        ("secret", &[("secret_id", &sec_a2)]),
    )
    .await;
    allow_rule(
        &pool,
        &id("p-cid-a2"),
        &o,
        Some(&va),
        &pa,
        ("connection", &[("app_connection_id", &conn_a2)]),
    )
    .await;

    // Before it lists anything, the session reaches nothing, whatever the
    // rules pick.
    assert_eq!(reached(&engine, &on, HOST).await.0, Vec::<String>::new());
    assert_eq!(
        reached(&engine, &on, "api.resend.com").await.1,
        Vec::<String>::new()
    );

    // The session lists its own, and every foreign one too: a list can
    // narrow what the vault gives, and can never widen it.
    for secret_id in [&sec_a, &sec_b, &sec_org] {
        lists(&pool, &on, &o, Listed::Secret(secret_id)).await;
    }
    for connection_id in [&conn_a, &conn_b, &conn_org] {
        lists(&pool, &on, &o, Listed::AppConnection(connection_id)).await;
    }
    // Its vault's own only, on every path, and of those only the listed.
    let (secrets, _) = reached(&engine, &on, HOST).await;
    assert_eq!(
        secrets,
        vec![sec_a.clone()],
        "secret ids and levels stay in the vault and in the session"
    );
    let (_, connections) = reached(&engine, &on, "api.resend.com").await;
    assert_eq!(
        connections,
        vec![conn_a.clone()],
        "connection ids and app + level stay in the vault and in the session"
    );

    // The session on a vault with no profile: refused at connect.
    assert!(refused(&engine, &none).await);

    reset(&pool, &format!("{P}s-")).await;
}

#[tokio::test]
async fn vault_fence_pg_guidance_points_a_session_at_its_vault_only() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool, &format!("{P}g-")).await;
    let engine = engine_with_pepper(&pool, std::time::Duration::from_secs(1));
    let id = |s: &str| format!("{P}g-{s}");
    let o = id("org");
    let (va, vb) = (id("va"), id("vb"));
    org(&pool, &o).await;
    workspace(&pool, &va, &o).await;
    workspace(&pool, &vb, &o).await;
    let pa = id("pa");
    profile(&pool, &pa, &o, &va).await;
    let (on, none) = (id("on"), id("none"));
    session(&pool, &on, &va, &o).await;
    session(&pool, &none, &vb, &o).await;
    // Only the organization and vault B hold a credential for these hosts.
    secret(&engine, &id("sec-org"), None, &o).await;
    secret(&engine, &id("sec-b"), Some(&vb), &o).await;
    connection(&pool, &id("conn-org"), None, &o).await;
    connection(&pool, &id("conn-b"), Some(&vb), &o).await;

    let restricted = |session_id: String, host: &'static str| {
        let engine = &engine;
        async move {
            let session = engine
                .find_session(&token_of(&session_id))
                .await
                .expect("the session resolves");
            engine
                .resolve_naming(&session, host, &[])
                .await
                .expect("resolve")
                .not_in_session
        }
    };
    // Nothing in the session's vault: no "your vault has this, ask your
    // person to add it" guidance pointing at a service it can never reach.
    assert!(restricted(on.clone(), HOST).await.is_none());
    assert!(restricted(on.clone(), "api.resend.com").await.is_none());
    // The session on a vault with no profile is told nothing: it is refused.
    assert!(refused(&engine, &none).await);
    // The control: a key of its own vault that it does not list is named.
    secret(&engine, &id("sec-a"), Some(&va), &o).await;
    assert!(
        restricted(on.clone(), HOST).await.is_some(),
        "a key of the session's own vault, not on its list, was not named"
    );

    reset(&pool, &format!("{P}g-")).await;
}

/// A rule the gateway can only read in part refuses the connect. The
/// control comes first: a good rule naming the profile resolves, so the
/// refusal below is the unreadable row and not the profile identity.
#[tokio::test]
async fn vault_fence_pg_a_partly_read_rule_refuses_a_session() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool, &format!("{P}r-")).await;
    let engine = engine_with_pepper(&pool, std::time::Duration::from_secs(1));
    let id = |s: &str| format!("{P}r-{s}");
    let o = id("org");
    let va = id("va");
    org(&pool, &o).await;
    workspace(&pool, &va, &o).await;
    let pa = id("pa");
    profile(&pool, &pa, &o, &va).await;
    let vc = id("vc");
    workspace(&pool, &vc, &o).await;
    let (on, none) = (id("on"), id("none"));
    session(&pool, &on, &va, &o).await;
    session(&pool, &none, &vc, &o).await;
    let rule = id("rule");
    allow_rule(
        &pool,
        &rule,
        &o,
        Some(&va),
        &pa,
        ("network", &[("host_pattern", HOST)]),
    )
    .await;

    let resolve = |session_id: String| {
        let engine = &engine;
        async move {
            let session = engine
                .find_session(&token_of(&session_id))
                .await
                .expect("the session resolves");
            engine.resolve_naming(&session, HOST, &[]).await.map(|_| ())
        }
    };
    // The control: a rule whose only identity is the profile loads.
    assert!(
        resolve(on.clone()).await.is_ok(),
        "a readable profile rule must not refuse the connect"
    );
    assert!(refused(&engine, &none).await);

    // The vault a request log row names: the session's vault.
    let vault_of = |session_id: String| {
        let engine = &engine;
        async move {
            let session = engine
                .find_session(&token_of(&session_id))
                .await
                .expect("the session resolves");
            engine
                .resolve_naming(&session, HOST, &[])
                .await
                .expect("resolve")
                .workspace_id
        }
    };
    assert_eq!(vault_of(on.clone()).await, Some(va.clone()));

    // An action no gateway version knows. Read leniently it would become an
    // allow, so the whole load is refused.
    sqlx::query("UPDATE policy_rules SET action = 'deny' WHERE id = $1")
        .bind(&rule)
        .execute(&pool)
        .await
        .unwrap();
    match resolve(on.clone()).await {
        Err(ConnectError::Internal(error)) => {
            let message = format!("{error:#}");
            assert!(message.contains("has an unknown action"), "{message}")
        }
        Err(
            ConnectError::InvalidToken | ConnectError::StoppedSession | ConnectError::PausedSession,
        ) => {
            panic!("refused as an unknown token")
        }
        Ok(()) => panic!("a partly read policy was enforced"),
    }

    reset(&pool, &format!("{P}r-")).await;
}

/// A soft-deleted service whose permission rules are kept: the
/// rule names it, the gateway reaches nothing; cleared again (a restore),
/// the same rule reaches it as before.
#[tokio::test]
async fn vault_fence_pg_a_deleted_service_with_its_rules_kept_injects_nothing() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool, &format!("{P}d-")).await;
    let engine = engine_with_pepper(&pool, std::time::Duration::from_secs(1));
    let id = |s: &str| format!("{P}d-{s}");
    let o = id("org");
    let va = id("va");
    org(&pool, &o).await;
    workspace(&pool, &va, &o).await;
    let pa = id("pa");
    profile(&pool, &pa, &o, &va).await;
    let on = id("on");
    session(&pool, &on, &va, &o).await;
    let (sec, conn) = (id("sec"), id("conn"));
    secret(&engine, &sec, Some(&va), &o).await;
    connection(&pool, &conn, Some(&va), &o).await;
    lists(&pool, &on, &o, Listed::Secret(&sec)).await;
    lists(&pool, &on, &o, Listed::AppConnection(&conn)).await;
    allow_rule(
        &pool,
        &id("r-sec"),
        &o,
        Some(&va),
        &pa,
        ("secret", &[("secret_id", &sec)]),
    )
    .await;
    allow_rule(
        &pool,
        &id("r-conn"),
        &o,
        Some(&va),
        &pa,
        ("connection", &[("app_connection_id", &conn)]),
    )
    .await;

    let mark = |deleted: bool| {
        let pool = pool.clone();
        let (sec, conn) = (sec.clone(), conn.clone());
        async move {
            for table in ["secrets", "app_connections"] {
                let row = if table == "secrets" { &sec } else { &conn };
                sqlx::query(&format!(
                    "UPDATE {table} SET deleted_at = CASE WHEN $2 THEN now() END WHERE id = $1"
                ))
                .bind(row)
                .bind(deleted)
                .execute(&pool)
                .await
                .unwrap();
            }
        }
    };

    let live = reached(&engine, &on, HOST).await;
    let live_conns = reached(&engine, &on, "api.resend.com").await.1;
    mark(true).await;
    let gone = reached(&engine, &on, HOST).await;
    let gone_conns = reached(&engine, &on, "api.resend.com").await.1;
    let rules_kept: i64 = sqlx::query_scalar("SELECT count(*) FROM policy_rules WHERE id LIKE $1")
        .bind(format!("{P}d-r-%"))
        .fetch_one(&pool)
        .await
        .unwrap();
    mark(false).await;
    let back = reached(&engine, &on, HOST).await;
    let back_conns = reached(&engine, &on, "api.resend.com").await.1;
    reset(&pool, &format!("{P}d-")).await;

    assert_eq!(live.0, vec![sec.clone()], "a live key is injected");
    assert_eq!(
        live_conns,
        vec![conn.clone()],
        "a live connection is reached"
    );
    assert_eq!(
        rules_kept, 2,
        "the rules stay while the services are deleted"
    );
    assert!(gone.0.is_empty(), "a deleted key injects nothing: {gone:?}");
    assert!(
        gone_conns.is_empty(),
        "a deleted connection is never reached"
    );
    assert_eq!(back.0, vec![sec], "a restored key is injected again");
    assert_eq!(
        back_conns,
        vec![conn],
        "a restored connection is reached again"
    );
}

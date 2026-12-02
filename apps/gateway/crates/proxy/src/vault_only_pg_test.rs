//! Never outside the vault, against REAL PostgreSQL: an
//! agent on its vault's profile gets only its vault's own secrets and
//! connections, through every selection path, whatever a rule names. An
//! agent with no profile row has no access: its connect is refused.
//!
//! The organization loaders are shown unused for the profile agent by their
//! rows never reaching the response: every organization item here is named
//! by a published rule the agent matches.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy vault_only_pg

use sqlx::PgPool;

use crate::connect::{ConnectError, PolicyEngineExt};
use crate::test_support::{
    agent_credential, agent_row, credential_token, engine_with_pepper, org, tag_of, test_pool,
    workspace,
};

const P: &str = "gwvo-";
const HOST: &str = "api.vault-only.test";

/// Each test owns its own id prefix: the two run in parallel on one
/// database, so a shared prefix would let one test's reset delete the
/// other's rows mid-run.
async fn reset(pool: &PgPool, prefix: &str) {
    let like = format!("{prefix}%");
    for sql in [
        "DELETE FROM policy_rule_targets WHERE rule_id LIKE $1",
        "DELETE FROM policy_rule_identities WHERE rule_id LIKE $1",
        "DELETE FROM policy_rules WHERE id LIKE $1",
        "DELETE FROM access_profile_agents WHERE agent_id LIKE $1",
        "DELETE FROM agent_credentials WHERE id LIKE $1",
        "DELETE FROM agents WHERE id LIKE $1",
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

/// An agent with a credential ([`token_of`]), on `profile` when set.
async fn agent(pool: &PgPool, id: &str, ws: &str, org: &str, profile: Option<&str>) {
    agent_row(pool, id, ws).await;
    agent_credential(pool, id, org, &tag_of(id)).await;
    if let Some(profile_id) = profile {
        sqlx::query(
            "INSERT INTO access_profile_agents (agent_id, access_profile_id, organization_id)
             VALUES ($1, $2, $3)",
        )
        .bind(id)
        .bind(profile_id)
        .bind(org)
        .execute(pool)
        .await
        .unwrap();
    }
}

/// The credential token of the agent `id`.
fn token_of(id: &str) -> String {
    credential_token(&tag_of(id))
}

/// A generic secret on `HOST`: in a vault when `ws` is set, else at the
/// organization's level. Sealed for its own row in `org`.
async fn secret(engine: &context::PolicyEngine, id: &str, ws: Option<&str>, org: &str) {
    let value = engine
        .crypto
        .encrypt(
            &format!("value-of-{id}"),
            &crypto::owners::SECRET_VALUE.owner(org, id),
        )
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO secrets
           (id, scope, vault_id, organization_id, name, type, encrypted_value, host_pattern,
            injection_config, updated_at)
         VALUES ($1, $2, $3, $4, $1, 'generic', $6, $5,
                 '{\"headerName\":\"x-test-key\"}'::jsonb, now())",
    )
    .bind(id)
    .bind(if ws.is_some() {
        "workspace"
    } else {
        "organization"
    })
    .bind(ws)
    .bind(ws.map_or(Some(org), |_| None))
    .bind(HOST)
    .bind(value)
    .execute(&engine.pool)
    .await
    .unwrap();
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

/// Who a rule names.
enum Who<'a> {
    Agent(&'a str),
    Profile(&'a str),
}

/// A published allow rule, at the organization's level (`ws` none) or a
/// vault's, naming `who`, with one target row given as SQL column values.
async fn allow_rule(
    pool: &PgPool,
    id: &str,
    org: &str,
    ws: Option<&str>,
    who: Who<'_>,
    target: (&str, &[(&str, &str)]),
) {
    sqlx::query(
        "INSERT INTO policy_rules
           (id, scope, organization_id, vault_id, status, generation, priority, name, action,
            updated_at)
         VALUES ($1, $2, $3, $4, 'published', 1, 1, $1, 'allow', now())",
    )
    .bind(id)
    .bind(if ws.is_some() {
        "workspace"
    } else {
        "organization"
    })
    .bind(ws.map_or(Some(org), |_| None))
    .bind(ws)
    .execute(pool)
    .await
    .unwrap();
    let (column, value) = match who {
        Who::Agent(a) => ("agent_id", a),
        Who::Profile(p) => ("access_profile_id", p),
    };
    sqlx::query(&format!(
        "INSERT INTO policy_rule_identities (id, rule_id, {column}) VALUES ($1 || '-i', $1, $2)"
    ))
    .bind(id)
    .bind(value)
    .execute(pool)
    .await
    .unwrap();
    let (kind, columns) = target;
    let names: Vec<&str> = columns.iter().map(|(c, _)| *c).collect();
    let binds: Vec<String> = (0..columns.len()).map(|i| format!("${}", i + 3)).collect();
    let sql = format!(
        "INSERT INTO policy_rule_targets (id, rule_id, kind, {}) VALUES ($1 || '-t', $1, $2, {})",
        names.join(", "),
        binds.join(", ")
    );
    let mut query = sqlx::query(&sql).bind(id).bind(kind);
    for (_, v) in columns {
        query = query.bind(*v);
    }
    query.execute(pool).await.unwrap();
}

/// Whether the connect of `agent_id` is refused like an unknown token.
async fn refused(engine: &context::PolicyEngine, agent_id: &str) -> bool {
    matches!(
        engine.find_agent(&token_of(agent_id)).await,
        Err(ConnectError::InvalidToken)
    )
}

/// The ids of the secrets and connections `agent_id` would inject on `host`.
async fn reached(
    engine: &context::PolicyEngine,
    agent_id: &str,
    host: &str,
) -> (Vec<String>, Vec<String>) {
    let agent = engine
        .find_agent(&token_of(agent_id))
        .await
        .expect("agent resolves");
    let response = engine
        .resolve_uncached(&agent, host)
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
async fn vault_only_pg_a_profile_agent_never_reaches_outside_its_vault() {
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
    let (on, none) = (id("on"), id("none"));
    agent(&pool, &on, &va, &o, Some(&pa)).await;
    agent(&pool, &none, &va, &o, None).await;

    let (sec_a, sec_b, sec_org) = (id("sec-a"), id("sec-b"), id("sec-org"));
    secret(&engine, &sec_a, Some(&va), &o).await;
    secret(&engine, &sec_b, Some(&vb), &o).await;
    secret(&engine, &sec_org, None, &o).await;
    let (conn_a, conn_b, conn_org) = (id("conn-a"), id("conn-b"), id("conn-org"));
    connection(&pool, &conn_a, Some(&va), &o).await;
    connection(&pool, &conn_b, Some(&vb), &o).await;
    connection(&pool, &conn_org, None, &o).await;

    // Rules for the profile agent, on its vault and at the organization:
    // its own items, plus every foreign one, through each selection path.
    for (who, rules) in [
        (Who::Profile(&pa), "p"),
        // The same naming the agent itself: such a rule matches nobody.
        (Who::Agent(&on), "n"),
    ] {
        let name = |s: &str| id(&format!("{rules}-{s}"));
        let whom = || match &who {
            Who::Profile(p) => Who::Profile(p),
            Who::Agent(a) => Who::Agent(a),
        };
        // Secret ids: own, another vault's (planted on A), the organization's.
        allow_rule(
            &pool,
            &name("sid-a"),
            &o,
            Some(&va),
            whom(),
            ("secret", &[("secret_id", &sec_a)]),
        )
        .await;
        allow_rule(
            &pool,
            &name("sid-b"),
            &o,
            Some(&va),
            whom(),
            ("secret", &[("secret_id", &sec_b)]),
        )
        .await;
        allow_rule(
            &pool,
            &name("sid-org"),
            &o,
            None,
            whom(),
            ("secret", &[("secret_id", &sec_org)]),
        )
        .await;
        // Secret level: the organization's level.
        allow_rule(
            &pool,
            &name("sscope-org"),
            &o,
            None,
            whom(),
            ("secret", &[("secret_scope", "organization")]),
        )
        .await;
        // Connection ids: own, another vault's, the organization's.
        allow_rule(
            &pool,
            &name("cid-a"),
            &o,
            Some(&va),
            whom(),
            ("connection", &[("app_connection_id", &conn_a)]),
        )
        .await;
        allow_rule(
            &pool,
            &name("cid-b"),
            &o,
            Some(&va),
            whom(),
            ("connection", &[("app_connection_id", &conn_b)]),
        )
        .await;
        allow_rule(
            &pool,
            &name("cid-org"),
            &o,
            None,
            whom(),
            ("connection", &[("app_connection_id", &conn_org)]),
        )
        .await;
        // App + level: every resend connection at the organization's level.
        allow_rule(
            &pool,
            &name("app-org"),
            &o,
            None,
            whom(),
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

    // The profile agent: its vault's own only, on every path.
    let (secrets, _) = reached(&engine, &on, HOST).await;
    assert_eq!(
        secrets,
        vec![sec_a.clone()],
        "secret ids and levels stay in the vault"
    );
    let (_, connections) = reached(&engine, &on, "api.resend.com").await;
    assert_eq!(
        connections,
        vec![conn_a.clone()],
        "connection ids and app + level stay in the vault"
    );

    // The no-row agent has no access: refused at connect.
    assert!(refused(&engine, &none).await);

    reset(&pool, &format!("{P}s-")).await;
}

#[tokio::test]
async fn vault_only_pg_guidance_points_a_profile_agent_at_its_vault_only() {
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
    agent(&pool, &on, &va, &o, Some(&pa)).await;
    agent(&pool, &none, &va, &o, None).await;
    // Only the organization and vault B hold a credential for these hosts.
    secret(&engine, &id("sec-org"), None, &o).await;
    secret(&engine, &id("sec-b"), Some(&vb), &o).await;
    connection(&pool, &id("conn-org"), None, &o).await;
    connection(&pool, &id("conn-b"), Some(&vb), &o).await;

    let restricted = |agent_id: String, host: &'static str| {
        let engine = &engine;
        async move {
            let agent = engine
                .find_agent(&token_of(&agent_id))
                .await
                .expect("agent resolves");
            engine
                .resolve_uncached(&agent, host)
                .await
                .expect("resolve")
                .access_restricted
        }
    };
    // Nothing in the profile agent's vault: no "attach this key" guidance
    // pointing at a credential it can never reach.
    assert!(restricted(on.clone(), HOST).await.is_none());
    assert!(restricted(on.clone(), "api.resend.com").await.is_none());
    // The no-row agent is told about nothing: it is refused at connect.
    assert!(refused(&engine, &none).await);

    reset(&pool, &format!("{P}g-")).await;
}

/// A rule the gateway can only read in part refuses the connect. The
/// control comes first: a good rule naming the profile resolves, so the
/// refusal below is the unreadable row and not the profile identity.
#[tokio::test]
async fn vault_only_pg_a_partly_read_rule_refuses_a_profile_agent() {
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
    let (on, none) = (id("on"), id("none"));
    agent(&pool, &on, &va, &o, Some(&pa)).await;
    agent(&pool, &none, &va, &o, None).await;
    let rule = id("rule");
    allow_rule(
        &pool,
        &rule,
        &o,
        Some(&va),
        Who::Profile(&pa),
        ("network", &[("host_pattern", HOST)]),
    )
    .await;

    let resolve = |agent_id: String| {
        let engine = &engine;
        async move {
            let agent = engine
                .find_agent(&token_of(&agent_id))
                .await
                .expect("agent resolves");
            engine.resolve_uncached(&agent, HOST).await.map(|_| ())
        }
    };
    // The control: a rule whose only identity is the profile loads.
    assert!(
        resolve(on.clone()).await.is_ok(),
        "a readable profile rule must not refuse the connect"
    );
    assert!(refused(&engine, &none).await);

    // The vault a request log row names: the profile agent's vault.
    let vault_of = |agent_id: String| {
        let engine = &engine;
        async move {
            let agent = engine
                .find_agent(&token_of(&agent_id))
                .await
                .expect("agent resolves");
            engine
                .resolve_uncached(&agent, HOST)
                .await
                .expect("resolve")
                .vault_id()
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
        Err(ConnectError::Internal(message)) => {
            assert!(message.contains("has an unknown action"), "{message}")
        }
        Err(ConnectError::InvalidToken) => panic!("refused as an unknown token"),
        Ok(()) => panic!("a partly read policy was enforced"),
    }

    reset(&pool, &format!("{P}r-")).await;
}

/// A soft-deleted item whose permission rules are kept: the
/// rule names it, the gateway reaches nothing; cleared again (a restore),
/// the same rule reaches it as before.
#[tokio::test]
async fn vault_only_pg_a_deleted_item_with_its_rules_kept_injects_nothing() {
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
    agent(&pool, &on, &va, &o, Some(&pa)).await;
    let (sec, conn) = (id("sec"), id("conn"));
    secret(&engine, &sec, Some(&va), &o).await;
    connection(&pool, &conn, Some(&va), &o).await;
    allow_rule(
        &pool,
        &id("r-sec"),
        &o,
        Some(&va),
        Who::Profile(&pa),
        ("secret", &[("secret_id", &sec)]),
    )
    .await;
    allow_rule(
        &pool,
        &id("r-conn"),
        &o,
        Some(&va),
        Who::Profile(&pa),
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
    assert_eq!(rules_kept, 2, "the rules stay while the items are deleted");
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

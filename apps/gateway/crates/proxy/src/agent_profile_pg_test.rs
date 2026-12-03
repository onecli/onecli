//! An agent's vault profile at connect, against REAL PostgreSQL:
//! the agent lookup reads the profile link in its one query, fenced by the
//! agent's organization, and `find_agent` refuses an agent with no profile
//! row and every broken link like an unknown token.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p proxy agent_profile_pg

use db::{AgentAccess, BrokenLink};
use sqlx::PgPool;

use crate::connect::{ConnectError, PolicyEngineExt};
use crate::test_support::{
    agent_credential, agent_row, engine_with_pepper, org, test_pool, workspace,
};

const P: &str = "gwap-";

async fn reset(pool: &PgPool) {
    let like = format!("{P}%");
    for sql in [
        "DELETE FROM access_profile_agents WHERE agent_id LIKE $1",
        "DELETE FROM agent_credentials WHERE id LIKE $1",
        "DELETE FROM agents WHERE id LIKE $1",
        "DELETE FROM access_profile_vaults WHERE vault_id LIKE $1",
        "DELETE FROM access_profiles WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

async fn profile(pool: &PgPool, id: &str, org: &str, vault: Option<&str>) {
    sqlx::query("INSERT INTO access_profiles (id, organization_id) VALUES ($1, $2)")
        .bind(id)
        .bind(org)
        .execute(pool)
        .await
        .unwrap();
    if let Some(vault) = vault {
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
}

/// An agent with a credential (tagged by `tag`), and its profile row when
/// `link` is set. Returns its token.
async fn agent(pool: &PgPool, id: &str, ws: &str, tag: &str, link: Option<(&str, &str)>) -> String {
    agent_row(pool, id, ws).await;
    let org: String = sqlx::query_scalar("SELECT organization_id FROM vaults WHERE id = $1")
        .bind(ws)
        .fetch_one(pool)
        .await
        .unwrap();
    let token = agent_credential(pool, id, &org, tag).await;
    if let Some((profile_id, org)) = link {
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
    token
}

#[tokio::test]
async fn agent_profile_pg_resolves_and_fails_closed() {
    let Some(pool) = test_pool().await else {
        return;
    };
    reset(&pool).await;
    let (org_a, org_b) = (format!("{P}org-a"), format!("{P}org-b"));
    let (v1, v2, vb) = (format!("{P}v1"), format!("{P}v2"), format!("{P}vb"));
    org(&pool, &org_a).await;
    org(&pool, &org_b).await;
    workspace(&pool, &v1, &org_a).await;
    workspace(&pool, &v2, &org_a).await;
    workspace(&pool, &vb, &org_b).await;
    let (p1, p2, p_nolink, p_b) = (
        format!("{P}p1"),
        format!("{P}p2"),
        format!("{P}p-nolink"),
        format!("{P}p-b"),
    );
    profile(&pool, &p1, &org_a, Some(&v1)).await;
    profile(&pool, &p2, &org_a, Some(&v2)).await;
    profile(&pool, &p_nolink, &org_a, None).await;
    profile(&pool, &p_b, &org_b, Some(&vb)).await;

    let id = |s: &str| format!("{P}{s}");
    let on = agent(&pool, &id("on"), &v1, "on", Some((&p1, &org_a))).await;
    let none = agent(&pool, &id("none"), &v1, "none", None).await;
    let mismatch = agent(&pool, &id("mismatch"), &v1, "mismatch", Some((&p2, &org_a))).await;
    let nolink = agent(
        &pool,
        &id("nolink"),
        &v1,
        "nolink",
        Some((&p_nolink, &org_a)),
    )
    .await;
    // A row naming another organization's profile.
    let foreign = agent(&pool, &id("foreign"), &v1, "foreign", Some((&p_b, &org_b))).await;

    let access = |agent: &str| {
        let (pool, org_a, agent) = (pool.clone(), org_a.clone(), agent.to_string());
        async move {
            db::find_agent_by_id_in_organization(&pool, &org_a, &agent)
                .await
                .unwrap()
                .expect("agent row")
                .access()
        }
    };
    assert_eq!(access(&id("on")).await, AgentAccess::Profile(p1.clone()));
    assert_eq!(
        access(&id("none")).await,
        AgentAccess::Broken(BrokenLink::NoProfileRow)
    );
    assert_eq!(
        access(&id("mismatch")).await,
        AgentAccess::Broken(BrokenLink::VaultMismatch)
    );
    assert_eq!(
        access(&id("nolink")).await,
        AgentAccess::Broken(BrokenLink::VaultLinkGone)
    );
    assert_eq!(
        access(&id("foreign")).await,
        AgentAccess::Broken(BrokenLink::ProfileGone),
        "the organization fence hides another organization's profile"
    );

    // The connect path: no profile row and a broken link are refused like
    // an unknown token.
    let engine = engine_with_pepper(&pool, std::time::Duration::from_secs(1));
    assert!(engine.find_agent(&on).await.is_ok());
    for (name, token) in [
        ("none", &none),
        ("mismatch", &mismatch),
        ("nolink", &nolink),
        ("foreign", &foreign),
    ] {
        assert!(
            matches!(
                engine.find_agent(token).await,
                Err(ConnectError::InvalidToken)
            ),
            "{name} must fail closed"
        );
    }

    // The profile gone: its row cascades, so the agent has no profile row
    // and no access.
    sqlx::query("DELETE FROM access_profiles WHERE id = $1")
        .bind(&p1)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        access(&id("on")).await,
        AgentAccess::Broken(BrokenLink::NoProfileRow)
    );
    assert!(matches!(
        engine.find_agent(&on).await,
        Err(ConnectError::InvalidToken)
    ));

    reset(&pool).await;
}

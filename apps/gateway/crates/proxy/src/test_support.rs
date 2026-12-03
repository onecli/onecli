//! Shared fixtures for the proxy crate's Postgres-backed tests.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//! skipped with a notice when unset locally, but MUST run in CI (fails loudly
//! otherwise).

use sqlx::PgPool;

pub(crate) async fn test_pool() -> Option<PgPool> {
    let Ok(url) = std::env::var("GATEWAY_TEST_DATABASE_URL") else {
        assert!(
            std::env::var("CI").is_err(),
            "GATEWAY_TEST_DATABASE_URL must be set in CI: the gateway proxy DB tests must not silently skip"
        );
        eprintln!("skipping: GATEWAY_TEST_DATABASE_URL unset");
        return None;
    };
    Some(
        db::create_pool(&url)
            .await
            .expect("connect to test database"),
    )
}

/// An organization row whose name and slug are its id.
pub(crate) async fn org(pool: &PgPool, id: &str) {
    sqlx::query(
        "INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, $1, $1, now())",
    )
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
}

/// A workspace row in `org`, named by its id.
pub(crate) async fn workspace(pool: &PgPool, id: &str, org: &str) {
    sqlx::query(
        "INSERT INTO vaults (id, name, organization_id, updated_at) VALUES ($1, $1, $2, now())",
    )
    .bind(id)
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
}

/// An agent row in `vault`, named by its id. It has no profile row yet, so
/// it has no access until [`on_vault_profile`] puts it on one.
pub(crate) async fn agent_row(pool: &PgPool, id: &str, vault: &str) {
    sqlx::query(
        "INSERT INTO agents (id, vault_id, name, identifier, updated_at)
         VALUES ($1, $2, $1, $1, now())",
    )
    .bind(id)
    .bind(vault)
    .execute(pool)
    .await
    .unwrap();
}

/// The id of the profile [`on_vault_profile`] gives `vault`.
pub(crate) fn vault_profile_id(vault: &str) -> String {
    format!("{vault}-profile")
}

/// Put `agent` on `vault`'s profile, as the API does at connect: the
/// profile, its vault link and the agent's row. The profile and the link
/// are made once per vault.
pub(crate) async fn on_vault_profile(pool: &PgPool, agent: &str, vault: &str, org: &str) {
    let profile = vault_profile_id(vault);
    sqlx::query(
        "INSERT INTO access_profiles (id, organization_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING",
    )
    .bind(&profile)
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO access_profile_vaults (access_profile_id, vault_id, organization_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(&profile)
    .bind(vault)
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO access_profile_agents (agent_id, access_profile_id, organization_id)
         VALUES ($1, $2, $3)",
    )
    .bind(agent)
    .bind(&profile)
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
}

/// The pepper [`agent_credential`] hashes with and [`engine_with_pepper`]
/// checks with.
pub(crate) const TEST_PEPPER: &str = "proxy-pg-test-pepper-0123456789abcdefghijklmn";

/// A live `oc_agent_` credential for `agent_id`, hashed under
/// [`TEST_PEPPER`]. `tag` makes its id: at most 12 of `a-z`, padded with
/// `a`. Its row id is the agent's id, so the test's prefix cleans it up.
/// Returns the token.
pub(crate) async fn agent_credential(
    pool: &PgPool,
    agent_id: &str,
    org: &str,
    tag: &str,
) -> String {
    let token = credential_token(tag);
    let token_id = context::credentials::agent_token_id(&token)
        .expect("a well-formed token")
        .to_string();
    let hash = context::credentials::CredentialHasher::new(TEST_PEPPER, "")
        .hash(&token)
        .expect("a hash");
    sqlx::query(
        "INSERT INTO agent_credentials
           (id, organization_id, agent_id, token_id, secret_hash, created_via, created_by)
         VALUES ($1, $2, $1, $3, $4, 'connect', 'test')",
    )
    .bind(agent_id)
    .bind(org)
    .bind(&token_id)
    .bind(hash)
    .execute(pool)
    .await
    .unwrap();
    token
}

/// A policy engine on `pool` that checks credentials under [`TEST_PEPPER`].
pub(crate) fn engine_with_pepper(
    pool: &PgPool,
    cache_ttl: std::time::Duration,
) -> context::PolicyEngine {
    let mut engine = context::PolicyEngine::test_with_pool(pool.clone(), cache_ttl);
    engine.credentials =
        std::sync::Arc::new(context::credentials::CredentialHasher::new(TEST_PEPPER, ""));
    engine
}

/// The token [`agent_credential`] makes for `tag`, without a lookup.
pub(crate) fn credential_token(tag: &str) -> String {
    let token_id = format!("{tag:a<12}");
    assert_eq!(token_id.len(), 12, "tag too long: {tag}");
    format!("oc_agent_{token_id}_{}", "0".repeat(43))
}

/// A credential tag made from an agent id: its last 12 letters of the
/// id alphabet. Unique enough for the ids one test makes.
pub(crate) fn tag_of(agent_id: &str) -> String {
    let kept: Vec<char> = agent_id
        .chars()
        .filter(|c| c.is_ascii_lowercase() || ('2'..='7').contains(c))
        .collect();
    kept[kept.len().saturating_sub(12)..].iter().collect()
}

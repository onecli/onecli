//! Shared fixtures for the proxy crate's Postgres-backed tests, and for the
//! server crate's tests of its doors (feature `test-support`, turned on only
//! from a `[dev-dependencies]` entry).
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//! skipped with a notice when unset locally, but MUST run in CI (fails loudly
//! otherwise).

use sqlx::PgPool;

pub async fn test_pool() -> Option<PgPool> {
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
pub async fn org(pool: &PgPool, id: &str) {
    sqlx::query(
        "INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, $1, $1, now())",
    )
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
}

/// A workspace row in `org`, named by its id.
pub async fn workspace(pool: &PgPool, id: &str, org: &str) {
    sqlx::query(
        "INSERT INTO vaults (id, name, organization_id, updated_at) VALUES ($1, $1, $2, now())",
    )
    .bind(id)
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
}

/// The id of the profile [`vault_profile`] gives `vault`.
pub fn vault_profile_id(vault: &str) -> String {
    format!("{vault}-profile")
}

/// Give `vault` its access profile and the link to it, as the API does when
/// a vault is made. Made once per vault.
pub async fn vault_profile(pool: &PgPool, vault: &str, org: &str) {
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
}

/// A person who is an active owner in `org`: someone who may start a
/// session on any of its vaults. Made once per id.
pub async fn person(pool: &PgPool, id: &str, org: &str) {
    sqlx::query(
        "INSERT INTO users (id, email, external_auth_id, updated_at)
         VALUES ($1, $1 || '@example.test', $1, now()) ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO organization_members (organization_id, user_id, user_email, role)
         VALUES ($1, $2, $2 || '@example.test', 'owner') ON CONFLICT DO NOTHING",
    )
    .bind(org)
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
}

/// The id of the person [`session_row`] makes the starter of `session_id`.
pub fn starter_of(session_id: &str) -> String {
    format!("{session_id}-starter")
}

/// The pepper [`session_row`] hashes with and [`engine_with_pepper`]
/// checks with.
pub const TEST_PEPPER: &str = "proxy-pg-test-pepper-0123456789abcdefghijklmn";

/// A live agent session `id` on `vault`, with no end, started by its own
/// person ([`starter_of`], an owner in `org`). Its token is
/// [`session_token`] of [`tag_of`] its id, hashed under [`TEST_PEPPER`].
/// It lists nothing yet ([`lists`]), and resolves only when its vault has a
/// profile ([`vault_profile`]). Returns the token.
pub async fn session_row(pool: &PgPool, id: &str, vault: &str, org: &str) -> String {
    let starter = starter_of(id);
    person(pool, &starter, org).await;
    let token = session_token(&tag_of(id));
    session_with_token(pool, id, vault, org, &token, TEST_PEPPER).await;
    token
}

/// [`session_row`], with the token and the pepper its hash is made under
/// chosen by the test. The starter ([`starter_of`]) must exist.
pub async fn session_with_token(
    pool: &PgPool,
    id: &str,
    vault: &str,
    org: &str,
    token: &str,
    pepper: &str,
) {
    insert_session(pool, id, vault, org, token, pepper, None).await;
}

/// Who an identity belongs to.
#[derive(Debug, Clone, Copy)]
pub enum IdentityOwner<'a> {
    /// A machine identity, of this vault.
    Vault(&'a str),
    /// A person's device.
    Person(&'a str),
}

/// An identity `id` in `org` that is on and not deleted, as the API makes
/// one. Its vault or its person must exist.
pub async fn identity(pool: &PgPool, id: &str, org: &str, owner: IdentityOwner<'_>) {
    let (vault, person) = match owner {
        IdentityOwner::Vault(vault) => (Some(vault), None),
        IdentityOwner::Person(person) => (None, Some(person)),
    };
    sqlx::query(
        "INSERT INTO identities (id, organization_id, vault_id, user_id, name)
         VALUES ($1, $2, $3, $4, $1)",
    )
    .bind(id)
    .bind(org)
    .bind(vault)
    .bind(person)
    .execute(pool)
    .await
    .unwrap();
}

/// [`session_with_token`], started by the identity `identity_id` and by no
/// person, as the API writes a session an identity starts.
pub async fn session_started_by_identity(
    pool: &PgPool,
    id: &str,
    vault: &str,
    org: &str,
    identity_id: &str,
    token: &str,
    pepper: &str,
) {
    insert_session(pool, id, vault, org, token, pepper, Some(identity_id)).await;
}

/// One session row: started by `identity` when one is named, else by the
/// session's own person ([`starter_of`]).
async fn insert_session(
    pool: &PgPool,
    id: &str,
    vault: &str,
    org: &str,
    token: &str,
    pepper: &str,
    identity: Option<&str>,
) {
    let token_id = context::credentials::session_token_id(token).expect("a well-formed token");
    let hash = context::credentials::CredentialHasher::new(pepper, "")
        .hash(token)
        .expect("a hash");
    sqlx::query(
        "INSERT INTO agent_sessions
           (id, organization_id, vault_id, name, token_id, secret_hash,
            started_by_user_id, started_by_identity_id, started_via)
         VALUES ($1, $2, $3, $1, $4, $5, $6, $7,
                 CASE WHEN $7::text IS NULL THEN 'dashboard' ELSE 'identity' END)",
    )
    .bind(id)
    .bind(org)
    .bind(vault)
    .bind(token_id)
    .bind(hash)
    .bind(identity.is_none().then(|| starter_of(id)))
    .bind(identity)
    .execute(pool)
    .await
    .unwrap();
}

/// What an `agent_session_access` row names.
#[derive(Debug, Clone, Copy)]
pub enum Listed<'a> {
    Secret(&'a str),
    AppConnection(&'a str),
    Source(&'a str),
}

/// Put one thing on `session`'s list, as the API does when a service is
/// added to a session.
pub async fn lists(pool: &PgPool, session: &str, org: &str, what: Listed<'_>) {
    let (column, id) = match what {
        Listed::Secret(id) => ("secret_id", id),
        Listed::AppConnection(id) => ("app_connection_id", id),
        Listed::Source(id) => ("external_source_id", id),
    };
    sqlx::query(&format!(
        "INSERT INTO agent_session_access (id, organization_id, session_id, {column})
         VALUES ($1 || '-' || $3, $2, $1, $3)"
    ))
    .bind(session)
    .bind(org)
    .bind(id)
    .execute(pool)
    .await
    .unwrap();
}

/// Delete the sessions, identities, people and memberships a test made
/// under `prefix`. A session's list goes with it. Run before the vaults and
/// organizations.
pub async fn reset_sessions(pool: &PgPool, prefix: &str) {
    let like = format!("{prefix}%");
    for sql in [
        "DELETE FROM agent_sessions WHERE id LIKE $1",
        "DELETE FROM identities WHERE id LIKE $1",
        "DELETE FROM organization_members WHERE organization_id LIKE $1",
        "DELETE FROM users WHERE id LIKE $1",
    ] {
        sqlx::query(sql).bind(&like).execute(pool).await.unwrap();
    }
}

/// A policy engine on `pool` that checks credentials under [`TEST_PEPPER`].
pub fn engine_with_pepper(pool: &PgPool, cache_ttl: std::time::Duration) -> context::PolicyEngine {
    let mut engine = context::PolicyEngine::test_with_pool(pool.clone(), cache_ttl);
    engine.credentials =
        std::sync::Arc::new(context::credentials::CredentialHasher::new(TEST_PEPPER, ""));
    engine
}

/// The token of the session whose tag is `tag`, without a lookup.
pub fn session_token(tag: &str) -> String {
    let token_id = format!("{tag:a<12}");
    assert_eq!(token_id.len(), 12, "tag too long: {tag}");
    format!("oc_agent_{token_id}_{}", "0".repeat(43))
}

/// A token tag made from a session id: its last 12 letters of the
/// id alphabet. Unique enough for the ids one test makes.
pub fn tag_of(session_id: &str) -> String {
    let kept: Vec<char> = session_id
        .chars()
        .filter(|c| c.is_ascii_lowercase() || ('2'..='7').contains(c))
        .collect();
    kept[kept.len().saturating_sub(12)..].iter().collect()
}

/// A generic secret on `host`: in a vault when `ws` is set, else at the
/// organization's level. Sealed for its own row in `org`.
pub async fn secret(
    engine: &context::PolicyEngine,
    id: &str,
    ws: Option<&str>,
    org: &str,
    host: &str,
) {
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
    .bind(host)
    .bind(value)
    .execute(&engine.pool)
    .await
    .unwrap();
}

/// A published rule with `action` (`allow` or `block`), at the organization's level (`ws` none) or a
/// vault's, naming `profile`, with one target row given as SQL column values.
pub async fn rule(
    pool: &PgPool,
    id: &str,
    org: &str,
    ws: Option<&str>,
    profile: &str,
    action: &str,
    target: (&str, &[(&str, &str)]),
) {
    sqlx::query(
        "INSERT INTO policy_rules
           (id, scope, organization_id, vault_id, status, generation, priority, name, action,
            updated_at)
         VALUES ($1, $2, $3, $4, 'published', 1, 1, $1, $5, now())",
    )
    .bind(id)
    .bind(if ws.is_some() {
        "workspace"
    } else {
        "organization"
    })
    .bind(ws.map_or(Some(org), |_| None))
    .bind(ws)
    .bind(action)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO policy_rule_identities (id, rule_id, access_profile_id)
         VALUES ($1 || '-i', $1, $2)",
    )
    .bind(id)
    .bind(profile)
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

//! Seeds for the check's database tests.

use sqlx::PgPool;

/// An agent of `vault`, with no profile.
pub(super) async fn agent_row(pool: &PgPool, vault: &str, agent: &str) {
    sqlx::query(
        "INSERT INTO agents (id, vault_id, name, identifier, updated_at)
         VALUES ($1, $2, $1, $1, now())",
    )
    .bind(agent)
    .bind(vault)
    .execute(pool)
    .await
    .unwrap();
}

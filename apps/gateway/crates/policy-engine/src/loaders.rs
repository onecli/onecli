//! Shared v2 policy loaders. The org-scope rule set loads and enforces in
//! every edition, and the direct-user principal resolver answers wherever the
//! identity hook (`context::hooks::Identity`) resolves nothing more.

use anyhow::{Context, Result};
use sqlx::PgPool;

use db::{PolicyRuleV2Row, POLICY_V2_SELECT};

/// Active published organization-scope rules (max published generation),
/// first-match ordered.
pub async fn find_published_policy_rules_v2_by_org(
    pool: &PgPool,
    organization_id: &str,
) -> Result<Vec<PolicyRuleV2Row>> {
    sqlx::query_as::<_, PolicyRuleV2Row>(&format!(
        r#"{POLICY_V2_SELECT}
           WHERE r.organization_id = $1 AND r.scope = 'organization'
             AND r.status = 'published' AND r.enabled = true
             AND r.generation = (
               SELECT max(generation) FROM policy_rules
               WHERE organization_id = $1 AND scope = 'organization'
                 AND status = 'published')
           ORDER BY r.priority, r.logical_id, r.id"#
    ))
    .bind(organization_id)
    .fetch_all(pool)
    .await
    .context("querying policy_rules by organization_id")
}

/// The direct principal set: DIRECT WorkspaceAccess user grants only,
/// filtered to ACTIVE (non-suspended) members of the workspace's org. Used
/// when the identity hook resolves nothing more, so group-bound rules cannot
/// match and nobody is inherited through a group.
pub async fn find_direct_user_principals(
    pool: &PgPool,
    workspace_id: &str,
    organization_id: &str,
) -> Result<Vec<String>> {
    let rows: Vec<(String,)> = sqlx::query_as(
        // The org fence is the membership join alone, and the liveness
        // predicate is `status <> 'suspended'` (NOT `= 'active'`). A fuller
        // resolver keeps its direct-user arm in lockstep with this query.
        r#"SELECT DISTINCT wa.user_id
           FROM vault_access wa
           JOIN organization_members om
             ON om.user_id = wa.user_id
            AND om.organization_id = $2
            AND om.status <> 'suspended'
           WHERE wa.vault_id = $1
             AND wa.user_id IS NOT NULL"#,
    )
    .bind(workspace_id)
    .bind(organization_id)
    .fetch_all(pool)
    .await
    .context("resolving direct-user principal set")?;
    Ok(rows.into_iter().map(|(id,)| id).collect())
}

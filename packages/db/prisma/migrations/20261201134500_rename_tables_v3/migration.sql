-- Gives the tables and columns that still carried older names their 3.0 names.
--
-- Names only. No row is read, written or moved. The one exception is
-- `request_logs`: its spare, nullable `vault_id` is dropped, so the table
-- keeps one vault id (the old `workspace_id`, under its new name).
--
-- Prisma writes a drop and a create for a rename. This file was made by
-- `prisma migrate dev --create-only` and then corrected into renames, the way
-- Prisma's guide to customizing a migration describes. The proof is the drift
-- check: after this migration, `prisma migrate diff` against the schema
-- reports no difference.
--
-- Each statement takes a short exclusive lock on its table. The timeout makes
-- a busy table fail the whole migration, with nothing changed (it runs in one
-- transaction), instead of holding every request behind it.
SET LOCAL lock_timeout = '5s';

-- 1. Tables

ALTER TABLE "workspaces" RENAME TO "vaults";
ALTER TABLE "workspace_access" RENAME TO "vault_access";
ALTER TABLE "vault_connections" RENAME TO "external_sources";
ALTER TABLE "policy_rules_v2" RENAME TO "policy_rules";
ALTER TABLE "agent_profiles" RENAME TO "access_profile_agents";
ALTER TABLE "resend_webhooks" RENAME TO "email_events";
ALTER TABLE "resend_bad_emails" RENAME TO "email_suppressions";

-- 2. One vault id on `request_logs`. The nullable copy was set only for an
-- agent on its vault's profile, always to the same vault, and nothing read it.

ALTER TABLE "request_logs" DROP COLUMN "vault_id";

-- 3. Columns

ALTER TABLE "agents" RENAME COLUMN "workspace_id" TO "vault_id";
ALTER TABLE "secrets" RENAME COLUMN "workspace_id" TO "vault_id";
ALTER TABLE "app_connections" RENAME COLUMN "workspace_id" TO "vault_id";
ALTER TABLE "app_configs" RENAME COLUMN "workspace_id" TO "vault_id";
ALTER TABLE "policy_rules" RENAME COLUMN "workspace_id" TO "vault_id";
ALTER TABLE "audit_logs" RENAME COLUMN "workspace_id" TO "vault_id";
ALTER TABLE "request_logs" RENAME COLUMN "workspace_id" TO "vault_id";
ALTER TABLE "onboarding_surveys" RENAME COLUMN "workspace_id" TO "vault_id";
ALTER TABLE "external_sources" RENAME COLUMN "workspace_id" TO "vault_id";
ALTER TABLE "vault_access" RENAME COLUMN "workspace_id" TO "vault_id";

ALTER TABLE "organizations" RENAME COLUMN "subscription_status" TO "usage_tier";
ALTER TABLE "secrets" RENAME COLUMN "op_ref" TO "onepassword_ref";
ALTER TABLE "invitations" RENAME COLUMN "invited_by_id" TO "invited_by_user_id";
ALTER TABLE "access_profile_vaults" RENAME COLUMN "profile_id" TO "access_profile_id";
ALTER TABLE "access_profile_agents" RENAME COLUMN "profile_id" TO "access_profile_id";
ALTER TABLE "policy_rule_identities" RENAME COLUMN "profile_id" TO "access_profile_id";

-- 4. Primary keys, foreign keys and indexes, to the names Prisma expects for
-- the new tables and columns. These statements are Prisma's own: what
-- `prisma migrate diff` prints for a database that already has parts 1 to 3.

-- AlterTable
ALTER TABLE "access_profile_agents" RENAME CONSTRAINT "agent_profiles_pkey" TO "access_profile_agents_pkey";
ALTER TABLE "email_events" RENAME CONSTRAINT "resend_webhooks_pkey" TO "email_events_pkey";
ALTER TABLE "email_suppressions" RENAME CONSTRAINT "resend_bad_emails_pkey" TO "email_suppressions_pkey";
ALTER TABLE "external_sources" RENAME CONSTRAINT "vault_connections_pkey" TO "external_sources_pkey";
ALTER TABLE "policy_rules" RENAME CONSTRAINT "policy_rules_v2_pkey" TO "policy_rules_pkey";
ALTER TABLE "vault_access" RENAME CONSTRAINT "workspace_access_pkey" TO "vault_access_pkey";
ALTER TABLE "vaults" RENAME CONSTRAINT "workspaces_pkey" TO "vaults_pkey";

-- RenameForeignKey
ALTER TABLE "access_profile_agents" RENAME CONSTRAINT "agent_profiles_agent_id_fkey" TO "access_profile_agents_agent_id_fkey";
ALTER TABLE "access_profile_agents" RENAME CONSTRAINT "agent_profiles_organization_id_fkey" TO "access_profile_agents_organization_id_fkey";
ALTER TABLE "access_profile_agents" RENAME CONSTRAINT "agent_profiles_profile_id_fkey" TO "access_profile_agents_access_profile_id_fkey";
ALTER TABLE "access_profile_agents" RENAME CONSTRAINT "agent_profiles_profile_in_org_fkey" TO "access_profile_agents_profile_in_org_fkey";
ALTER TABLE "access_profile_vaults" RENAME CONSTRAINT "access_profile_vaults_profile_id_fkey" TO "access_profile_vaults_access_profile_id_fkey";
ALTER TABLE "agents" RENAME CONSTRAINT "agents_workspace_id_fkey" TO "agents_vault_id_fkey";
ALTER TABLE "app_configs" RENAME CONSTRAINT "app_configs_workspace_id_fkey" TO "app_configs_vault_id_fkey";
ALTER TABLE "app_connections" RENAME CONSTRAINT "app_connections_workspace_id_fkey" TO "app_connections_vault_id_fkey";
ALTER TABLE "audit_logs" RENAME CONSTRAINT "audit_logs_workspace_id_fkey" TO "audit_logs_vault_id_fkey";
ALTER TABLE "external_sources" RENAME CONSTRAINT "vault_connections_workspace_id_fkey" TO "external_sources_vault_id_fkey";
ALTER TABLE "invitations" RENAME CONSTRAINT "invitations_invited_by_id_fkey" TO "invitations_invited_by_user_id_fkey";
ALTER TABLE "onboarding_surveys" RENAME CONSTRAINT "onboarding_surveys_workspace_id_fkey" TO "onboarding_surveys_vault_id_fkey";
ALTER TABLE "policy_rule_identities" RENAME CONSTRAINT "policy_rule_identities_profile_id_fkey" TO "policy_rule_identities_access_profile_id_fkey";
ALTER TABLE "policy_rules" RENAME CONSTRAINT "policy_rules_v2_created_by_user_id_fkey" TO "policy_rules_created_by_user_id_fkey";
ALTER TABLE "policy_rules" RENAME CONSTRAINT "policy_rules_v2_organization_id_fkey" TO "policy_rules_organization_id_fkey";
ALTER TABLE "policy_rules" RENAME CONSTRAINT "policy_rules_v2_workspace_id_fkey" TO "policy_rules_vault_id_fkey";
ALTER TABLE "secrets" RENAME CONSTRAINT "secrets_workspace_id_fkey" TO "secrets_vault_id_fkey";
ALTER TABLE "vault_access" RENAME CONSTRAINT "workspace_access_created_by_user_id_fkey" TO "vault_access_created_by_user_id_fkey";
ALTER TABLE "vault_access" RENAME CONSTRAINT "workspace_access_group_id_fkey" TO "vault_access_group_id_fkey";
ALTER TABLE "vault_access" RENAME CONSTRAINT "workspace_access_user_id_fkey" TO "vault_access_user_id_fkey";
ALTER TABLE "vault_access" RENAME CONSTRAINT "workspace_access_workspace_id_fkey" TO "vault_access_vault_id_fkey";
ALTER TABLE "vaults" RENAME CONSTRAINT "workspaces_created_by_user_id_fkey" TO "vaults_created_by_user_id_fkey";
ALTER TABLE "vaults" RENAME CONSTRAINT "workspaces_organization_id_fkey" TO "vaults_organization_id_fkey";
ALTER TABLE "vaults" RENAME CONSTRAINT "workspaces_personal_user_id_fkey" TO "vaults_personal_user_id_fkey";

-- RenameIndex
ALTER INDEX "agent_profiles_organization_id_idx" RENAME TO "access_profile_agents_organization_id_idx";
ALTER INDEX "agent_profiles_profile_id_idx" RENAME TO "access_profile_agents_access_profile_id_idx";
ALTER INDEX "access_profile_vaults_profile_id_key" RENAME TO "access_profile_vaults_access_profile_id_key";
ALTER INDEX "agents_workspace_id_identifier_key" RENAME TO "agents_vault_id_identifier_key";
ALTER INDEX "agents_workspace_id_idx" RENAME TO "agents_vault_id_idx";
ALTER INDEX "app_configs_workspace_id_provider_key" RENAME TO "app_configs_vault_id_provider_key";
ALTER INDEX "app_connections_workspace_id_provider_idx" RENAME TO "app_connections_vault_id_provider_idx";
ALTER INDEX "audit_logs_workspace_id_created_at_idx" RENAME TO "audit_logs_vault_id_created_at_idx";
ALTER INDEX "resend_bad_emails_email_idx" RENAME TO "email_suppressions_email_idx";
ALTER INDEX "vault_connections_workspace_id_provider_key" RENAME TO "external_sources_vault_id_provider_key";
ALTER INDEX "onboarding_surveys_workspace_id_key" RENAME TO "onboarding_surveys_vault_id_key";
ALTER INDEX "policy_rule_identities_profile_id_idx" RENAME TO "policy_rule_identities_access_profile_id_idx";
ALTER INDEX "policy_rule_identities_rule_id_profile_id_key" RENAME TO "policy_rule_identities_rule_id_access_profile_id_key";
ALTER INDEX "policy_rules_v2_organization_id_idx" RENAME TO "policy_rules_organization_id_idx";
ALTER INDEX "policy_rules_v2_scope_organization_id_workspace_id_status_p_idx" RENAME TO "policy_rules_scope_organization_id_vault_id_status_priority_idx";
ALTER INDEX "policy_rules_v2_workspace_id_idx" RENAME TO "policy_rules_vault_id_idx";
ALTER INDEX "request_logs_workspace_id_created_at_idx" RENAME TO "request_logs_vault_id_created_at_idx";
ALTER INDEX "secrets_workspace_id_idx" RENAME TO "secrets_vault_id_idx";
ALTER INDEX "workspace_access_group_id_idx" RENAME TO "vault_access_group_id_idx";
ALTER INDEX "workspace_access_user_id_idx" RENAME TO "vault_access_user_id_idx";
ALTER INDEX "workspace_access_workspace_id_group_id_key" RENAME TO "vault_access_vault_id_group_id_key";
ALTER INDEX "workspace_access_workspace_id_user_id_key" RENAME TO "vault_access_vault_id_user_id_key";
ALTER INDEX "workspaces_id_organization_id_key" RENAME TO "vaults_id_organization_id_key";
ALTER INDEX "workspaces_organization_id_idx" RENAME TO "vaults_organization_id_idx";
ALTER INDEX "workspaces_organization_id_slug_key" RENAME TO "vaults_organization_id_slug_key";

-- 5. Three names Prisma does not manage: a partial unique index and two CHECK
-- rules, each made by an earlier migration's own SQL. Postgres has already
-- rewritten the CHECK definitions to the new column names.

ALTER INDEX "workspaces_organization_id_personal_user_id_key" RENAME TO "vaults_organization_id_personal_user_id_key";
ALTER TABLE "policy_rules" RENAME CONSTRAINT "policy_rules_v2_scope_shape" TO "policy_rules_scope_shape";
ALTER TABLE "vault_access" RENAME CONSTRAINT "workspace_access_one_principal" TO "vault_access_one_principal";

-- 6. Postgres 18 keeps a name for every NOT NULL rule, and a rename leaves the
-- name it was made with (`projects_organization_id_not_null` on `vaults`).
-- Give each NOT NULL rule on the tables above its plain name,
-- <table>_<column>_not_null. A name that would be too long, or is taken, is
-- left as it is. Older Postgres versions have no such rows, so the loop does
-- nothing there. Prisma does not look at these names.

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.relname AS table_name,
           con.conname AS old_name,
           c.relname || '_' || a.attname || '_not_null' AS new_name
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
    WHERE n.nspname = current_schema()
      AND con.contype = 'n'
      AND c.relname IN (
        'vaults', 'vault_access', 'external_sources', 'policy_rules',
        'access_profile_agents', 'email_events', 'email_suppressions',
        'agents', 'secrets', 'app_connections', 'app_configs', 'audit_logs',
        'request_logs', 'onboarding_surveys', 'organizations', 'invitations',
        'access_profile_vaults', 'policy_rule_identities'
      )
      AND con.conname <> c.relname || '_' || a.attname || '_not_null'
      AND length(c.relname || '_' || a.attname || '_not_null') <= 63
      AND NOT EXISTS (
        SELECT 1 FROM pg_constraint taken
        WHERE taken.conrelid = con.conrelid
          AND taken.conname = c.relname || '_' || a.attname || '_not_null'
      )
    ORDER BY c.relname, a.attnum
  LOOP
    EXECUTE format(
      'ALTER TABLE %I RENAME CONSTRAINT %I TO %I',
      r.table_name, r.old_name, r.new_name
    );
  END LOOP;
END $$;

-- 7. A deployment may have a reader of its own that is updated apart from
-- this migration and still says `resend_bad_emails` until then. This view
-- keeps that read working. It is removed by a later migration.

CREATE VIEW "resend_bad_emails" AS
  SELECT "id", "email", "event_type", "created_at" FROM "email_suppressions";

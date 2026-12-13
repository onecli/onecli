-- Remove the placeholder accounts that user provisioning made, with their
-- vaults, and then the provisioning table itself.
--
-- Provisioning (`POST /v1/team/provisions` and the `/claim` link) made a
-- member that could never sign in: a `provision-<id>` login with the email
-- `provision-<id>@onecli.internal`, a vault it created, and an old key. The
-- feature is gone, so nothing can claim those accounts any more. A claimed
-- account is a real person and keeps everything: the claim gave it a real
-- login and email, and moved the vault to it.
--
-- The delete order mirrors the app's own teardown: a vault's content
-- (deleteWorkspaceContent), the rules that named only what goes
-- (dropPrincipalFromPolicyInTx), then the per-user rows of deleteAccount.
-- Rows that only point at a placeholder (a vault's creator, a token's maker)
-- keep a null instead, through their own SET NULL keys.
--
-- A no-op wherever no placeholder exists (self-host without the feature,
-- fresh installs, dev). Then the table goes in every case.

-- If a lock is not free in 5 seconds the file fails and rolls back, and it
-- is run again, so it never holds a queue of writes behind it.
SET LOCAL lock_timeout = '5s';

DO $cleanup$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "users"
     WHERE "external_auth_id" LIKE 'provision-%'
       AND "email" LIKE 'provision-%@onecli.internal'
  ) THEN
    RETURN;
  END IF;

  -- A placeholder carries both marks. Either one alone is someone else.
  CREATE TEMPORARY TABLE "placeholder_users" AS
    SELECT "id" FROM "users"
     WHERE "external_auth_id" LIKE 'provision-%'
       AND "email" LIKE 'provision-%@onecli.internal';
  -- The vaults they made, and any personal vault of theirs. A claimed vault
  -- names its real owner instead.
  CREATE TEMPORARY TABLE "placeholder_vaults" AS
    SELECT "id" FROM "workspaces"
     WHERE "created_by_user_id" IN (SELECT "id" FROM "placeholder_users")
        OR "personal_user_id" IN (SELECT "id" FROM "placeholder_users");
  CREATE TEMPORARY TABLE "placeholder_agents" AS
    SELECT "id" FROM "agents"
     WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults");
  CREATE TEMPORARY TABLE "placeholder_profiles" AS
    SELECT "profile_id" AS "id" FROM "access_profile_vaults"
     WHERE "vault_id" IN (SELECT "id" FROM "placeholder_vaults");
  -- CTAS collects no statistics and autovacuum never visits temp tables:
  -- without ANALYZE the planner may seq-scan request_logs instead of using
  -- its (workspace_id, created_at) index.
  ANALYZE "placeholder_users";
  ANALYZE "placeholder_vaults";
  ANALYZE "placeholder_agents";
  ANALYZE "placeholder_profiles";

  -- Refuse, changing nothing, if a placeholder owns an organization: the
  -- organization would be left with no owner.
  IF EXISTS (
    SELECT 1 FROM "organization_members"
     WHERE "user_id" IN (SELECT "id" FROM "placeholder_users")
       AND "role" = 'owner'
  ) THEN
    RAISE EXCEPTION 'remove_user_provisioning: a placeholder owns an organization; nothing was deleted';
  END IF;

  -- Refuse, changing nothing, if a placeholder's vault reaches anyone else:
  -- a sharing row for another person or a group, an agent of another vault
  -- drawing from it, or a connection elsewhere built on one of its own.
  -- Each would make the delete take something a real person uses.
  IF EXISTS (
    SELECT 1 FROM "workspace_access"
     WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults")
       AND ("group_id" IS NOT NULL
         OR "user_id" NOT IN (SELECT "id" FROM "placeholder_users"))
  ) OR EXISTS (
    SELECT 1 FROM "agent_profiles"
     WHERE "profile_id" IN (SELECT "id" FROM "placeholder_profiles")
       AND "agent_id" NOT IN (SELECT "id" FROM "placeholder_agents")
  ) OR EXISTS (
    SELECT 1 FROM "app_connections" c
     WHERE c."source_connection_id" IN (
             SELECT "id" FROM "app_connections"
              WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults"))
       AND coalesce(c."workspace_id", '') NOT IN (SELECT "id" FROM "placeholder_vaults")
  ) THEN
    RAISE EXCEPTION 'remove_user_provisioning: a placeholder vault is shared with someone else; nothing was deleted';
  END IF;

  -- First, while every identity is still there: a rule whose every identity
  -- is a placeholder, one of their agents or one of their vaults' records
  -- goes. The identities cascade below, and a rule left with no identity is
  -- for everyone. A rule naming someone else too only loses these.
  DELETE FROM "policy_rules_v2" r
   WHERE r."id" IN (
           SELECT "rule_id" FROM "policy_rule_identities"
            WHERE "user_id" IN (SELECT "id" FROM "placeholder_users")
               OR "agent_id" IN (SELECT "id" FROM "placeholder_agents")
               OR "profile_id" IN (SELECT "id" FROM "placeholder_profiles"))
     AND NOT EXISTS (
           SELECT 1 FROM "policy_rule_identities" i
            WHERE i."rule_id" = r."id"
              AND NOT (coalesce(i."user_id" IN (SELECT "id" FROM "placeholder_users"), false)
                    OR coalesce(i."agent_id" IN (SELECT "id" FROM "placeholder_agents"), false)
                    OR coalesce(i."profile_id" IN (SELECT "id" FROM "placeholder_profiles"), false)));

  -- The vaults (deleteWorkspaceContent order). Agents cascade their
  -- credentials and profile rows; secrets and app connections cascade their
  -- budgets, versions, item links and rule targets.
  DELETE FROM "request_logs" WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults");
  DELETE FROM "agents" WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults");
  DELETE FROM "app_connections" WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults");
  DELETE FROM "secrets" WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults");
  DELETE FROM "app_configs" WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults");
  DELETE FROM "vault_connections" WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults");
  DELETE FROM "onboarding_surveys" WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults");
  DELETE FROM "audit_logs" WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults");
  DELETE FROM "api_keys" WHERE "workspace_id" IN (SELECT "id" FROM "placeholder_vaults");
  -- An old key tied to one of these vaults is turned off, not deleted, as
  -- the app does: its row stays for the audit trail.
  UPDATE "managing_keys" SET "revoked_at" = now()
   WHERE "legacy_workspace_id" IN (SELECT "id" FROM "placeholder_vaults")
     AND "revoked_at" IS NULL;
  -- The vault's record goes with it, taking its links and rule identities.
  DELETE FROM "access_profiles" WHERE "id" IN (SELECT "id" FROM "placeholder_profiles");
  -- Cascades the vault's own rules, sharing rows, item links and tokens.
  DELETE FROM "workspaces" WHERE "id" IN (SELECT "id" FROM "placeholder_vaults");

  -- The accounts (deleteAccount's per-user rows). Their sessions, logins,
  -- managing keys, group memberships, sharing rows and rule identities
  -- cascade; rows they made elsewhere keep a null maker.
  --
  -- An invitation one sent (an admin placeholder's key could) names it with
  -- RESTRICT. As account deletion does, it is handed to another owner of
  -- its organization, the stored sender email kept, or deleted when the
  -- organization has none.
  UPDATE "invitations" i
     SET "invited_by_id" = (
           SELECT m."user_id" FROM "organization_members" m
            WHERE m."organization_id" = i."organization_id"
              AND m."role" = 'owner'
              AND m."status" <> 'suspended'
              AND m."user_id" NOT IN (SELECT "id" FROM "placeholder_users")
            ORDER BY m."created_at" ASC
            LIMIT 1)
   WHERE i."invited_by_id" IN (SELECT "id" FROM "placeholder_users")
     AND EXISTS (
           SELECT 1 FROM "organization_members" m
            WHERE m."organization_id" = i."organization_id"
              AND m."role" = 'owner'
              AND m."status" <> 'suspended'
              AND m."user_id" NOT IN (SELECT "id" FROM "placeholder_users"));
  DELETE FROM "invitations" WHERE "invited_by_id" IN (SELECT "id" FROM "placeholder_users");
  DELETE FROM "organization_members" WHERE "user_id" IN (SELECT "id" FROM "placeholder_users");
  DELETE FROM "api_keys" WHERE "user_id" IN (SELECT "id" FROM "placeholder_users");
  DELETE FROM "onboarding_surveys" WHERE "user_id" IN (SELECT "id" FROM "placeholder_users");
  DELETE FROM "audit_logs" WHERE "user_id" IN (SELECT "id" FROM "placeholder_users");
  DELETE FROM "user_provisions"
   WHERE "user_id" IN (SELECT "id" FROM "placeholder_users")
      OR "provisioned_by_id" IN (SELECT "id" FROM "placeholder_users");
  DELETE FROM "users" WHERE "id" IN (SELECT "id" FROM "placeholder_users");

  DROP TABLE "placeholder_profiles";
  DROP TABLE "placeholder_agents";
  DROP TABLE "placeholder_vaults";
  DROP TABLE "placeholder_users";
END
$cleanup$;

-- The provisioning table, with every row still in it (pending, expired or
-- claimed: nothing reads them any more).

-- DropForeignKey
ALTER TABLE "user_provisions" DROP CONSTRAINT "user_provisions_organization_id_fkey";

-- DropForeignKey
ALTER TABLE "user_provisions" DROP CONSTRAINT "user_provisions_provisioned_by_id_fkey";

-- DropForeignKey
ALTER TABLE "user_provisions" DROP CONSTRAINT "user_provisions_user_id_fkey";

-- DropTable
DROP TABLE "user_provisions";

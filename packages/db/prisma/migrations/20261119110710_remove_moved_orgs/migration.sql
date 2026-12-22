-- Remove the organizations that moved to another deployment, with all of
-- their data.
--
-- An org whose home_deployment is not 'onecli' was copied to, and is now
-- served by, a separate product with its own database. It is frozen here and
-- will never be served again, so it goes: its workspaces and everything in
-- them, its org-level rows, and the users who belonged to no other org.
-- Users who also belong to an org that stays keep their account and lose
-- only the membership.
--
-- Stripe is not touched. Those orgs' subscriptions belong to the other
-- product now. Their events reach the webhook as events for an org this
-- database does not hold, and are ignored.
--
-- The delete order mirrors the app-level teardown (deleteWorkspaceContent,
-- deleteOrganizationContent and deleteAccount in packages/api) and covers
-- every foreign key into organizations, workspaces and users: SET NULL
-- children (secrets, app connections and configs, API keys, audit logs,
-- budgets) are deleted explicitly so nothing is orphaned, and request_logs,
-- budget_spends and user_provisions.workspace_id carry no foreign key at all.
--
-- A no-op wherever no org moved (self-host, dev).

DO $cleanup$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "organizations" WHERE "home_deployment" <> 'onecli') THEN
    RETURN;
  END IF;

  CREATE TEMPORARY TABLE "moved_orgs" AS
    SELECT "id" FROM "organizations" WHERE "home_deployment" <> 'onecli';
  CREATE TEMPORARY TABLE "moved_workspaces" AS
    SELECT "id" FROM "workspaces"
     WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  -- Users with no membership outside the moved orgs.
  CREATE TEMPORARY TABLE "moved_users" AS
    SELECT DISTINCT m."user_id" AS "id" FROM "organization_members" m
     WHERE m."organization_id" IN (SELECT "id" FROM "moved_orgs")
       AND NOT EXISTS (
         SELECT 1 FROM "organization_members" x
          WHERE x."user_id" = m."user_id"
            AND x."organization_id" NOT IN (SELECT "id" FROM "moved_orgs"));
  CREATE TEMPORARY TABLE "moved_rules" AS
    SELECT "id" FROM "policy_rules_v2"
     WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs")
        OR "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  -- CTAS collects no statistics and autovacuum never visits temp tables:
  -- without ANALYZE the planner may seq-scan request_logs instead of using
  -- its (workspace_id, created_at) index.
  ANALYZE "moved_orgs";
  ANALYZE "moved_workspaces";
  ANALYZE "moved_users";
  ANALYZE "moved_rules";

  -- Refuse, changing nothing, if a moved org shares anything with an org that
  -- stays. Each of these would otherwise reach into a staying tenant: a rule
  -- left identity-less applies to everyone in its scope, and a derived
  -- connection would lose its source. (A shared Stripe customer cannot
  -- happen: stripe_customer_id is unique.)
  IF EXISTS (
    SELECT 1 FROM "policy_rule_identities"
     WHERE "rule_id" NOT IN (SELECT "id" FROM "moved_rules")
       AND ("user_id" IN (SELECT "id" FROM "moved_users")
         OR "agent_id" IN (SELECT "id" FROM "agents" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces"))
         OR "group_id" IN (SELECT "id" FROM "groups" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs")))
  ) OR EXISTS (
    SELECT 1 FROM "app_connections" c
     WHERE c."source_connection_id" IN (
             SELECT "id" FROM "app_connections"
              WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs")
                 OR "workspace_id" IN (SELECT "id" FROM "moved_workspaces"))
       AND coalesce(c."organization_id", '') NOT IN (SELECT "id" FROM "moved_orgs")
       AND coalesce(c."workspace_id", '') NOT IN (SELECT "id" FROM "moved_workspaces")
  ) THEN
    RAISE EXCEPTION 'remove_moved_orgs: a moved org shares data with an org that stays; nothing was deleted';
  END IF;

  -- Workspace children (deleteWorkspaceContent order). Agents cascade their
  -- policy identities; secrets cascade their budgets and rule targets; app
  -- connections cascade their rule targets and derived connections.
  DELETE FROM "request_logs" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  DELETE FROM "agents" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  DELETE FROM "app_connections" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  DELETE FROM "secrets" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  DELETE FROM "app_configs" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  DELETE FROM "vault_connections" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  DELETE FROM "onboarding_surveys" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  DELETE FROM "audit_logs" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  DELETE FROM "api_keys" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  DELETE FROM "budgets" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  DELETE FROM "user_provisions" WHERE "workspace_id" IN (SELECT "id" FROM "moved_workspaces");
  -- Cascades the workspace's rules and access bindings.
  DELETE FROM "workspaces" WHERE "id" IN (SELECT "id" FROM "moved_workspaces");

  -- Org children (deleteOrganizationContent order, plus the enterprise
  -- directory rows whose foreign keys RESTRICT the org delete). Groups
  -- cascade their members, role mappings, access bindings and identities;
  -- availability rules cascade their identities.
  DELETE FROM "audit_logs" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "secrets" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "api_keys" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "app_connections" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "app_configs" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "invitations" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "user_provisions" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "budgets" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "budget_spends" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "app_availability_rules" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "groups" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "group_role_mappings" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "organization_domains" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "organization_scim_tokens" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "organization_sso_connections" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  DELETE FROM "organization_members" WHERE "organization_id" IN (SELECT "id" FROM "moved_orgs");
  -- Cascades the org's rules and AWS Marketplace rows.
  DELETE FROM "organizations" WHERE "id" IN (SELECT "id" FROM "moved_orgs");

  -- Users who belonged only to the moved orgs (deleteAccount's per-user
  -- rows). Their sessions, accounts, group memberships, access bindings and
  -- policy identities cascade; rows they created elsewhere keep a null
  -- creator.
  DELETE FROM "api_keys" WHERE "user_id" IN (SELECT "id" FROM "moved_users");
  DELETE FROM "user_provisions"
   WHERE "user_id" IN (SELECT "id" FROM "moved_users")
      OR "provisioned_by_id" IN (SELECT "id" FROM "moved_users");
  DELETE FROM "invitations" WHERE "invited_by_id" IN (SELECT "id" FROM "moved_users");
  DELETE FROM "onboarding_surveys" WHERE "user_id" IN (SELECT "id" FROM "moved_users");
  DELETE FROM "audit_logs" WHERE "user_id" IN (SELECT "id" FROM "moved_users");
  DELETE FROM "users" WHERE "id" IN (SELECT "id" FROM "moved_users");

  DROP TABLE "moved_rules";
  DROP TABLE "moved_users";
  DROP TABLE "moved_workspaces";
  DROP TABLE "moved_orgs";
END
$cleanup$;

-- An index on the child side of every foreign key that had none.
--
-- PostgreSQL indexes the parent side of a foreign key, never the child
-- side. Without one, each delete of a parent row reads the whole child
-- table to find the rows that point at it: deleting a person checked about
-- fifteen tables that way. `audit_logs` gets its index in the next
-- migration, built without blocking writes.
--
-- Made by `prisma migrate dev --create-only`. The statements are Prisma's
-- own. The lock timeout was added by hand: Prisma writes none. A plain
-- build blocks writes to its table while it runs. These tables are small
-- (a person's and an organization's settings), so a build takes
-- milliseconds, and a busy table fails the whole migration, with nothing
-- changed (it runs in one transaction), instead of holding every request
-- behind it.
SET LOCAL lock_timeout = '5s';

-- CreateIndex
CREATE INDEX "app_availability_rules_created_by_user_id_idx" ON "app_availability_rules"("created_by_user_id");

-- CreateIndex
CREATE INDEX "aws_marketplace_licenses_subscription_id_idx" ON "aws_marketplace_licenses"("subscription_id");

-- CreateIndex
CREATE INDEX "demo_sandboxes_agent_session_id_idx" ON "demo_sandboxes"("agent_session_id");

-- CreateIndex
CREATE INDEX "demo_sandboxes_vault_id_organization_id_idx" ON "demo_sandboxes"("vault_id", "organization_id");

-- CreateIndex
CREATE INDEX "group_members_created_by_user_id_idx" ON "group_members"("created_by_user_id");

-- CreateIndex
CREATE INDEX "identities_user_id_idx" ON "identities"("user_id");

-- CreateIndex
CREATE INDEX "invitations_invited_by_user_id_idx" ON "invitations"("invited_by_user_id");

-- CreateIndex
CREATE INDEX "managing_keys_user_id_idx" ON "managing_keys"("user_id");

-- CreateIndex
CREATE INDEX "onboarding_surveys_user_id_idx" ON "onboarding_surveys"("user_id");

-- CreateIndex
CREATE INDEX "organization_domains_created_by_user_id_idx" ON "organization_domains"("created_by_user_id");

-- CreateIndex
CREATE INDEX "organization_scim_tokens_created_by_user_id_idx" ON "organization_scim_tokens"("created_by_user_id");

-- CreateIndex
CREATE INDEX "organization_sso_connections_created_by_user_id_idx" ON "organization_sso_connections"("created_by_user_id");

-- CreateIndex
CREATE INDEX "policy_rules_created_by_user_id_idx" ON "policy_rules"("created_by_user_id");

-- CreateIndex
CREATE INDEX "service_vault_links_created_by_user_id_idx" ON "service_vault_links"("created_by_user_id");

-- CreateIndex
CREATE INDEX "service_versions_created_by_user_id_idx" ON "service_versions"("created_by_user_id");

-- CreateIndex
CREATE INDEX "vault_access_created_by_user_id_idx" ON "vault_access"("created_by_user_id");

-- CreateIndex
CREATE INDEX "vaults_created_by_user_id_idx" ON "vaults"("created_by_user_id");

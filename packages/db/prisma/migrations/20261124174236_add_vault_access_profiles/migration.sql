/*
  Warnings:

  - A unique constraint covering the columns `[rule_id,profile_id]` on the table `policy_rule_identities` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "policy_rule_identities" ADD COLUMN     "profile_id" TEXT;

-- CreateTable
CREATE TABLE "access_profiles" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "access_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "access_profile_vaults" (
    "profile_id" TEXT NOT NULL,
    "vault_id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,

    CONSTRAINT "access_profile_vaults_pkey" PRIMARY KEY ("profile_id","vault_id")
);

-- CreateTable
CREATE TABLE "agent_profiles" (
    "agent_id" TEXT NOT NULL,
    "profile_id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,

    CONSTRAINT "agent_profiles_pkey" PRIMARY KEY ("agent_id")
);

-- CreateTable
CREATE TABLE "data_move_origins" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "source_id" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "data_move_origins_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "access_profiles_organization_id_idx" ON "access_profiles"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "access_profile_vaults_profile_id_key" ON "access_profile_vaults"("profile_id");

-- CreateIndex
CREATE UNIQUE INDEX "access_profile_vaults_vault_id_key" ON "access_profile_vaults"("vault_id");

-- CreateIndex
CREATE INDEX "access_profile_vaults_organization_id_idx" ON "access_profile_vaults"("organization_id");

-- CreateIndex
CREATE INDEX "agent_profiles_profile_id_idx" ON "agent_profiles"("profile_id");

-- CreateIndex
CREATE INDEX "agent_profiles_organization_id_idx" ON "agent_profiles"("organization_id");

-- CreateIndex
CREATE INDEX "data_move_origins_kind_source_id_idx" ON "data_move_origins"("kind", "source_id");

-- CreateIndex
CREATE INDEX "data_move_origins_organization_id_idx" ON "data_move_origins"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "data_move_origins_kind_source_id_target_id_key" ON "data_move_origins"("kind", "source_id", "target_id");

-- CreateIndex
CREATE INDEX "policy_rule_identities_profile_id_idx" ON "policy_rule_identities"("profile_id");

-- CreateIndex
CREATE UNIQUE INDEX "policy_rule_identities_rule_id_profile_id_key" ON "policy_rule_identities"("rule_id", "profile_id");

-- AddForeignKey
ALTER TABLE "policy_rule_identities" ADD CONSTRAINT "policy_rule_identities_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "access_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "access_profiles" ADD CONSTRAINT "access_profiles_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "access_profile_vaults" ADD CONSTRAINT "access_profile_vaults_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "access_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "access_profile_vaults" ADD CONSTRAINT "access_profile_vaults_vault_id_fkey" FOREIGN KEY ("vault_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "access_profile_vaults" ADD CONSTRAINT "access_profile_vaults_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "access_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "data_move_origins" ADD CONSTRAINT "data_move_origins_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Widen the one-principal CHECK to the new profile column (hand-added: Prisma
-- cannot express a CHECK). Replaces the three-column form made in
-- 20260727035117_drop_agent_groups. Dropping and adding it in one migration
-- only widens it, so a row valid before stays valid.
ALTER TABLE "policy_rule_identities" DROP CONSTRAINT "policy_rule_identities_one_principal";
ALTER TABLE "policy_rule_identities" ADD CONSTRAINT "policy_rule_identities_one_principal"
  CHECK (num_nonnulls("agent_id", "user_id", "group_id", "profile_id") = 1);

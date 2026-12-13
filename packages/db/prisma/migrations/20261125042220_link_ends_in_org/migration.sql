/*
  Warnings:

  - A unique constraint covering the columns `[id,organization_id]` on the table `access_profiles` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[id,organization_id]` on the table `workspaces` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateIndex
CREATE UNIQUE INDEX "access_profiles_id_organization_id_key" ON "access_profiles"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "workspaces_id_organization_id_key" ON "workspaces"("id", "organization_id");

-- AddForeignKey
ALTER TABLE "access_profile_vaults" ADD CONSTRAINT "access_profile_vaults_vault_in_org_fkey" FOREIGN KEY ("vault_id", "organization_id") REFERENCES "workspaces"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "access_profile_vaults" ADD CONSTRAINT "access_profile_vaults_profile_in_org_fkey" FOREIGN KEY ("profile_id", "organization_id") REFERENCES "access_profiles"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_profile_in_org_fkey" FOREIGN KEY ("profile_id", "organization_id") REFERENCES "access_profiles"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

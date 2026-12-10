/*
  Warnings:

  - A unique constraint covering the columns `[managing_key_id,vault_id]` on the table `agents` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "agents" ADD COLUMN     "managing_key_id" TEXT;

-- AlterTable
ALTER TABLE "cli_auth_sessions" ADD COLUMN     "use_only" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE UNIQUE INDEX "agents_managing_key_id_vault_id_key" ON "agents"("managing_key_id", "vault_id");

-- AddForeignKey
ALTER TABLE "agents" ADD CONSTRAINT "agents_managing_key_id_fkey" FOREIGN KEY ("managing_key_id") REFERENCES "managing_keys"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One live credential per agent, as before, except a person's own short
-- credentials for a vault (`created_via = 'vault_session'`): their row keeps
-- a few live at once, capped by the service. Prisma cannot say "where", so
-- it is added here.
DROP INDEX "agent_credentials_live_agent_key";
CREATE UNIQUE INDEX "agent_credentials_live_agent_key"
  ON "agent_credentials"("agent_id")
  WHERE "revoked_at" IS NULL AND "created_via" <> 'vault_session';

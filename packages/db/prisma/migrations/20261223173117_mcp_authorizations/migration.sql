-- AlterTable
ALTER TABLE "agent_sessions" ADD COLUMN     "started_by_mcp_client" TEXT;

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN     "mcp_apps_off" TEXT[] DEFAULT ARRAY['other']::TEXT[];

-- CreateTable
CREATE TABLE "mcp_authorizations" (
    "id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "redirect_uri" TEXT NOT NULL,
    "state" TEXT,
    "code_challenge" TEXT NOT NULL,
    "resource_vault_id" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "approved_at" TIMESTAMP(3),
    "user_id" TEXT,
    "organization_id" TEXT,
    "vault_id" TEXT,
    "all_services" BOOLEAN NOT NULL DEFAULT false,
    "service_ids" TEXT[],
    "session_expires_at" TIMESTAMP(3),
    "code_hash" TEXT,
    "code_expires_at" TIMESTAMP(3),
    "redeemed_at" TIMESTAMP(3),
    "agent_session_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_authorizations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcp_authorizations_code_hash_key" ON "mcp_authorizations"("code_hash");

-- CreateIndex
CREATE INDEX "mcp_authorizations_expires_at_idx" ON "mcp_authorizations"("expires_at");

-- AlterTable
ALTER TABLE "agents" ADD COLUMN     "provider" TEXT;

-- AlterTable
ALTER TABLE "connect_tokens" ADD COLUMN     "agent_name" TEXT,
ADD COLUMN     "created_by_key_id" TEXT,
ADD COLUMN     "expires_at" TIMESTAMP(3),
ADD COLUMN     "provider" TEXT,
ADD COLUMN     "single_use" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "used_at" TIMESTAMP(3);

-- One live standing token per vault, and any number of one-use tokens.
-- The index made with the table counted every live row, so it is replaced
-- by one over the standing rows only. Prisma cannot say "where", so it is
-- added here. Both index steps run in one transaction, so there is no
-- moment without the rule.
BEGIN;
DROP INDEX "connect_tokens_live_vault_key";
CREATE UNIQUE INDEX "connect_tokens_live_vault_key"
  ON "connect_tokens"("vault_id")
  WHERE "revoked_at" IS NULL AND "single_use" = false;
COMMIT;

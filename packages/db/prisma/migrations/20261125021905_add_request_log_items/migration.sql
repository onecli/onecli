-- AlterTable
ALTER TABLE "request_logs" ADD COLUMN     "credential_id" TEXT,
ADD COLUMN     "decision" TEXT,
ADD COLUMN     "item_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "vault_id" TEXT;

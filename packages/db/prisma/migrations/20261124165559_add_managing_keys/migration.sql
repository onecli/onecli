-- AlterTable
ALTER TABLE "cli_auth_sessions" ADD COLUMN     "key_ciphertext" TEXT,
ADD COLUMN     "managing_key_id" TEXT;

-- AlterTable
ALTER TABLE "sessions" ADD COLUMN     "reauthenticated_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "managing_keys" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "token_id" TEXT,
    "secret_hash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "permissions" TEXT[],
    "created_via" TEXT NOT NULL,
    "legacy_workspace_id" TEXT,
    "expires_at" TIMESTAMP(3),
    "last_used_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "managing_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "managing_keys_token_id_key" ON "managing_keys"("token_id");

-- CreateIndex
CREATE UNIQUE INDEX "managing_keys_secret_hash_key" ON "managing_keys"("secret_hash");

-- CreateIndex
CREATE INDEX "managing_keys_organization_id_idx" ON "managing_keys"("organization_id");

-- CreateIndex
CREATE INDEX "managing_keys_organization_id_user_id_idx" ON "managing_keys"("organization_id", "user_id");

-- AddForeignKey
ALTER TABLE "managing_keys" ADD CONSTRAINT "managing_keys_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "managing_keys" ADD CONSTRAINT "managing_keys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A live key's name is unique per person per organization. A revoked key
-- frees its name. Prisma cannot say "where", so it is added here.
CREATE UNIQUE INDEX "managing_keys_live_name_key"
  ON "managing_keys"("organization_id", "user_id", "name") WHERE "revoked_at" IS NULL;

-- CreateTable
CREATE TABLE "connect_tokens" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "vault_id" TEXT NOT NULL,
    "token_id" TEXT NOT NULL,
    "secret_hash" TEXT NOT NULL,
    "created_by_user_id" TEXT,
    "last_used_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connect_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "connect_tokens_token_id_key" ON "connect_tokens"("token_id");

-- CreateIndex
CREATE UNIQUE INDEX "connect_tokens_secret_hash_key" ON "connect_tokens"("secret_hash");

-- CreateIndex
CREATE INDEX "connect_tokens_organization_id_idx" ON "connect_tokens"("organization_id");

-- CreateIndex
CREATE INDEX "connect_tokens_vault_id_idx" ON "connect_tokens"("vault_id");

-- AddForeignKey
ALTER TABLE "connect_tokens" ADD CONSTRAINT "connect_tokens_vault_in_org_fkey" FOREIGN KEY ("vault_id", "organization_id") REFERENCES "workspaces"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connect_tokens" ADD CONSTRAINT "connect_tokens_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- One live connect token per vault. A rotated or turned-off token keeps
-- its row. Prisma cannot say "where", so it is added here.
CREATE UNIQUE INDEX "connect_tokens_live_vault_key"
  ON "connect_tokens"("vault_id") WHERE "revoked_at" IS NULL;

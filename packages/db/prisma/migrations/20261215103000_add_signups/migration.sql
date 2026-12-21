-- AlterTable
ALTER TABLE "organizations" ADD COLUMN     "unclaimed_until" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "signups" (
    "id" TEXT NOT NULL,
    "claim_token_hash" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "device_key_id" TEXT NOT NULL,
    "organization_id" TEXT,
    "placeholder_user_id" TEXT,
    "name" TEXT,
    "kind" TEXT,
    "use_only" BOOLEAN NOT NULL DEFAULT false,
    "services" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "email_hash" TEXT,
    "email_masked" TEXT,
    "status" TEXT NOT NULL DEFAULT 'unclaimed',
    "opened_at" TIMESTAMP(3),
    "claimed_at" TIMESTAMP(3),
    "claimed_by_user_id" TEXT,
    "claimed_organization_id" TEXT,
    "claimed_vault_id" TEXT,
    "services_dismissed_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "signups_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "signups_claim_token_hash_key" ON "signups"("claim_token_hash");

-- CreateIndex
CREATE UNIQUE INDEX "signups_device_key_id_key" ON "signups"("device_key_id");

-- CreateIndex
CREATE UNIQUE INDEX "signups_organization_id_key" ON "signups"("organization_id");

-- CreateIndex
CREATE INDEX "signups_status_expires_at_idx" ON "signups"("status", "expires_at");

-- CreateIndex
CREATE INDEX "signups_email_hash_idx" ON "signups"("email_hash");

-- CreateIndex
CREATE INDEX "signups_claimed_vault_id_idx" ON "signups"("claimed_vault_id");

-- CreateTable
CREATE TABLE "llm_device_sign_ins" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "vault_id" TEXT NOT NULL,
    "device_auth_id" TEXT NOT NULL,
    "user_code" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "item_id" TEXT,
    "error" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "llm_device_sign_ins_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "llm_device_sign_ins_user_id_created_at_idx" ON "llm_device_sign_ins"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "llm_device_sign_ins_expires_at_idx" ON "llm_device_sign_ins"("expires_at");

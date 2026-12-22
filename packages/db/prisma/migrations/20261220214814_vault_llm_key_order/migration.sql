-- CreateTable
CREATE TABLE "vault_llm_key_order" (
    "organization_id" TEXT NOT NULL,
    "vault_id" TEXT NOT NULL,
    "secret_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "vault_llm_key_order_pkey" PRIMARY KEY ("vault_id","secret_id")
);

-- CreateIndex
CREATE INDEX "vault_llm_key_order_organization_id_idx" ON "vault_llm_key_order"("organization_id");

-- CreateIndex
CREATE INDEX "vault_llm_key_order_secret_id_idx" ON "vault_llm_key_order"("secret_id");

-- AddForeignKey
ALTER TABLE "vault_llm_key_order" ADD CONSTRAINT "vault_llm_key_order_vault_in_org_fkey" FOREIGN KEY ("vault_id", "organization_id") REFERENCES "vaults"("id", "organization_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "vault_llm_key_order" ADD CONSTRAINT "vault_llm_key_order_secret_id_fkey" FOREIGN KEY ("secret_id") REFERENCES "secrets"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

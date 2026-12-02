-- The new table is empty, so each key below only needs its lock for a
-- moment. If a lock is not free in 5 seconds the file fails and rolls
-- back, and it is run again, so it never holds a queue of writes behind
-- it.
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "item_vault_links" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "item_scope" TEXT NOT NULL DEFAULT 'organization',
    "secret_id" TEXT,
    "app_connection_id" TEXT,
    "vault_id" TEXT,
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "item_vault_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "item_vault_links_organization_id_idx" ON "item_vault_links"("organization_id");

-- CreateIndex
CREATE INDEX "item_vault_links_vault_id_idx" ON "item_vault_links"("vault_id");

-- AddForeignKey
ALTER TABLE "item_vault_links" ADD CONSTRAINT "item_vault_links_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "item_vault_links" ADD CONSTRAINT "item_vault_links_secret_in_org_fkey" FOREIGN KEY ("secret_id", "organization_id", "item_scope") REFERENCES "secrets"("id", "organization_id", "scope") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "item_vault_links" ADD CONSTRAINT "item_vault_links_app_connection_in_org_fkey" FOREIGN KEY ("app_connection_id", "organization_id", "item_scope") REFERENCES "app_connections"("id", "organization_id", "scope") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "item_vault_links" ADD CONSTRAINT "item_vault_links_vault_in_org_fkey" FOREIGN KEY ("vault_id", "organization_id") REFERENCES "workspaces"("id", "organization_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "item_vault_links" ADD CONSTRAINT "item_vault_links_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- Below: by hand. The schema file cannot say a CHECK or a partial index.

-- Only an item with the organization scope can be linked. The column is
-- part of the key to the item, so a vault's own item never matches.
ALTER TABLE "item_vault_links" ADD CONSTRAINT "item_vault_links_item_scope_check" CHECK ("item_scope" = 'organization');

-- A link names exactly one item.
ALTER TABLE "item_vault_links" ADD CONSTRAINT "item_vault_links_one_item_check" CHECK (num_nonnulls("secret_id", "app_connection_id") = 1);

-- One row per item and vault.
CREATE UNIQUE INDEX "item_vault_links_secret_vault_key" ON "item_vault_links"("secret_id", "vault_id") WHERE "secret_id" IS NOT NULL AND "vault_id" IS NOT NULL;
CREATE UNIQUE INDEX "item_vault_links_app_connection_vault_key" ON "item_vault_links"("app_connection_id", "vault_id") WHERE "app_connection_id" IS NOT NULL AND "vault_id" IS NOT NULL;

-- At most one "all vaults" row per item.
CREATE UNIQUE INDEX "item_vault_links_secret_all_vaults_key" ON "item_vault_links"("secret_id") WHERE "secret_id" IS NOT NULL AND "vault_id" IS NULL;
CREATE UNIQUE INDEX "item_vault_links_app_connection_all_vaults_key" ON "item_vault_links"("app_connection_id") WHERE "app_connection_id" IS NOT NULL AND "vault_id" IS NULL;

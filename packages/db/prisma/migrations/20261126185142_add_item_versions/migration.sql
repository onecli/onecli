-- AlterTable
ALTER TABLE "secrets" ADD COLUMN     "current_version" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "item_versions" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "secret_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "encrypted_value" TEXT,
    "config" JSONB NOT NULL,
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "item_versions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "item_versions_organization_id_idx" ON "item_versions"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "item_versions_secret_id_version_key" ON "item_versions"("secret_id", "version");

-- AddForeignKey
ALTER TABLE "item_versions" ADD CONSTRAINT "item_versions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item_versions" ADD CONSTRAINT "item_versions_secret_id_fkey" FOREIGN KEY ("secret_id") REFERENCES "secrets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "item_versions" ADD CONSTRAINT "item_versions_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

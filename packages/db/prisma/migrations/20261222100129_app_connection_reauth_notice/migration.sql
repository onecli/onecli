-- AlterTable
ALTER TABLE "app_connections" ADD COLUMN     "reauth_notice_for" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "app_connections_reauth_required_at_idx" ON "app_connections"("reauth_required_at");

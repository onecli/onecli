-- AlterTable
ALTER TABLE "app_connections" ADD COLUMN     "deleted_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "secrets" ADD COLUMN     "deleted_at" TIMESTAMPTZ(3);

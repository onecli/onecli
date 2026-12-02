-- AlterTable
ALTER TABLE "app_connections" ADD COLUMN     "enabled" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "secrets" ADD COLUMN     "enabled" BOOLEAN NOT NULL DEFAULT true;

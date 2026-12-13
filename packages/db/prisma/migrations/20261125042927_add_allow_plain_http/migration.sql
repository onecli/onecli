-- AlterTable
ALTER TABLE "app_connections" ADD COLUMN     "allow_plain_http" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "secrets" ADD COLUMN     "allow_plain_http" BOOLEAN NOT NULL DEFAULT false;

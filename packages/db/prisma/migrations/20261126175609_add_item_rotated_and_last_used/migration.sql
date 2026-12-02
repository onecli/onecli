-- AlterTable
ALTER TABLE "app_connections" ADD COLUMN     "last_used_at" TIMESTAMP(3),
ADD COLUMN     "rotated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "secrets" ADD COLUMN     "last_used_at" TIMESTAMP(3),
ADD COLUMN     "rotated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Existing rows: the value was last set when the row was made, as far as
-- anything recorded says.
UPDATE "secrets" SET "rotated_at" = "created_at";
UPDATE "app_connections" SET "rotated_at" = "connected_at";

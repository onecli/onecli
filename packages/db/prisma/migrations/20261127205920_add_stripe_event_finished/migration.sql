-- AlterTable
ALTER TABLE "stripe_events" ADD COLUMN     "claimed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "processed_at" TIMESTAMP(3);

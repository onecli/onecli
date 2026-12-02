/*
  Warnings:

  - A unique constraint covering the columns `[token_hash]` on the table `invitations` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "invitations" ADD COLUMN     "token_hash" TEXT,
ALTER COLUMN "token" DROP NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "invitations_token_hash_key" ON "invitations"("token_hash");

-- No row keeps its plaintext token: after this statement
-- `SELECT count(*) FROM invitations WHERE token IS NOT NULL` is 0.
--
-- Open invites end here. Every invite still pending and without a hash is
-- marked expired and gets no hash, so a link made before this migration is
-- refused after it. An admin sends the invite again, and the new one is
-- stored as a hash only. An open invite that already has a hash stays open,
-- so running this statement a second time ends no invite made since.
--
-- An invite already accepted keeps the SHA-256 of its token (hex, the form
-- the service writes), so its own person clicking the old email again still
-- lands in their organization. It cannot be accepted a second time.
--
-- Cancelled and expired invites lose the token and get no hash.
--
-- Every right-hand side reads the row as it was before this statement.
UPDATE "invitations"
SET "token_hash" = CASE
      WHEN "status" = 'accepted' AND "token" IS NOT NULL
        THEN encode(sha256(convert_to("token", 'UTF8')), 'hex')
      ELSE "token_hash"
    END,
    "status" = CASE
      WHEN "status" = 'pending' AND "token_hash" IS NULL THEN 'expired'
      ELSE "status"
    END,
    "token" = NULL;

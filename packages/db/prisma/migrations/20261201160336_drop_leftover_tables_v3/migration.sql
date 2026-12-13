-- Removes what no build reads any more.
--
--   - `budgets` and `budget_spends`: nothing reads or writes the spend limits
--     they held.
--   - `cli_auth_sessions.api_key`: a sign-in from the CLI hands its key over
--     in `key_ciphertext`.
--   - `invitations.token`: an invitation is found by `token_hash`, and
--     `20261125111117_hash_invite_tokens` emptied this column.
--   - the `resend_bad_emails` view, which `20261201134500_rename_tables_v3`
--     left for a reader that still used the table's old name.
--
-- Made by `prisma migrate dev --create-only`. Sections 1 to 4 were added by
-- hand: Prisma writes no lock, guard or data change and does not track the
-- view. The statements of section 5 are Prisma's own.

-- 1. Each statement below takes a short exclusive lock on its table, and
-- dropping the foreign keys of `budgets` takes one on the tables they point
-- at. The timeout makes a busy table fail the whole migration, with nothing
-- changed (it runs in one transaction), instead of holding every request
-- behind it.
SET LOCAL lock_timeout = '5s';

-- The two tables that are read before they are changed are locked first, so
-- no row can be written between the read and the drop.
LOCK TABLE "invitations", "budgets" IN ACCESS EXCLUSIVE MODE;

-- 2. Refuse, changing nothing, if a spend limit is still set: dropping the
-- table would lose something a person set. `budget_spends` is not asked: it
-- holds only running totals for those limits. `cli_auth_sessions.api_key` is
-- not asked either: no build from here on reads it, so a sign-in waiting on
-- it could not be finished.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "budgets") THEN
    RAISE EXCEPTION 'drop_leftover_tables_v3: the budgets table still holds rows; nothing was changed';
  END IF;
END $$;

-- 3. An invitation that still holds a plaintext token was written, after
-- `20261125111117_hash_invite_tokens`, by a build older than that migration.
-- Its `token_hash`, if it has one, belongs to a link that write replaced.
-- While the column was there no link opened such a row. With the column
-- gone the hash would be all that is left, so the row is closed here the
-- way that migration closed the rows it found:
--
--   - a pending one is marked expired and gets no hash, so no link opens it
--     and an admin sends the invite again;
--   - an accepted one keeps the SHA-256 of the token it was accepted with
--     (hex, the form the service writes), so its own person clicking the old
--     email again still lands in their organization;
--   - a cancelled or expired one gets no hash.
--
-- Every right-hand side reads the row as it was before this statement. A
-- row with no plaintext is not touched.
UPDATE "invitations"
SET "token_hash" = CASE
      WHEN "status" = 'accepted'
        THEN encode(sha256(convert_to("token", 'UTF8')), 'hex')
      ELSE NULL
    END,
    "status" = CASE
      WHEN "status" = 'pending' THEN 'expired'
      ELSE "status"
    END
WHERE "token" IS NOT NULL;

-- 4. DropView
DROP VIEW IF EXISTS "resend_bad_emails";

-- 5. DropForeignKey
ALTER TABLE "budgets" DROP CONSTRAINT "budgets_organization_id_fkey";

-- DropForeignKey
ALTER TABLE "budgets" DROP CONSTRAINT "budgets_secret_id_fkey";

-- DropForeignKey
ALTER TABLE "budgets" DROP CONSTRAINT "budgets_workspace_id_fkey";

-- DropIndex
DROP INDEX "invitations_token_idx";

-- DropIndex
DROP INDEX "invitations_token_key";

-- AlterTable
ALTER TABLE "cli_auth_sessions" DROP COLUMN "api_key";

-- AlterTable
ALTER TABLE "invitations" DROP COLUMN "token";

-- DropTable
DROP TABLE "budget_spends";

-- DropTable
DROP TABLE "budgets";

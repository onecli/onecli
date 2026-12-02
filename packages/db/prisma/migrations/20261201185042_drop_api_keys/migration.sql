-- Removes `api_keys`, which held each old `oc_` and `oc_org_` key as it is.
--
-- A key is a `managing_keys` row that holds only a hash of it, and no build
-- from here on reads or writes `api_keys`. Rows still in the table go with
-- it: a key that has no `managing_keys` row stops working, and its holder
-- makes a new one.
--
-- Made by `prisma migrate dev --create-only`. The lock timeout was added by
-- hand: Prisma writes none. The other statements are Prisma's own.

-- Each statement below takes a short exclusive lock on `api_keys`, and
-- dropping a foreign key takes one on the table it points at. The timeout
-- makes a busy table fail the whole migration, with nothing changed (it runs
-- in one transaction), instead of holding every request behind it.
SET LOCAL lock_timeout = '5s';

-- DropForeignKey
ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_organization_id_fkey";

-- DropForeignKey
ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_user_id_fkey";

-- DropForeignKey
ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_workspace_id_fkey";

-- DropTable
DROP TABLE "api_keys";

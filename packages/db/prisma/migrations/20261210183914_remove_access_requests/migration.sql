-- Removes `access_requests`: a live agent session asking a person for one
-- more service or for more time. A session now keeps what it was given,
-- and only a person changes it. No build from here on reads or writes the
-- table. Rows still in it go with it.
--
-- `agent_sessions_id_organization_id_vault_id_key` goes too: it was there
-- only as the target of the requests' key to their session.
--
-- Made by `prisma migrate dev --create-only`. The lock timeout was added by
-- hand: Prisma writes none. The other statements are Prisma's own.

-- Dropping a foreign key and an index takes a short exclusive lock on the
-- tables they belong to, `agent_sessions` among them, which every call of
-- an agent session reads. The timeout makes a busy table fail the whole
-- migration, with nothing changed (it runs in one transaction), instead of
-- holding every request behind it.
SET LOCAL lock_timeout = '5s';

-- DropForeignKey
ALTER TABLE "access_requests" DROP CONSTRAINT "access_requests_app_connection_id_fkey";

-- DropForeignKey
ALTER TABLE "access_requests" DROP CONSTRAINT "access_requests_secret_id_fkey";

-- DropForeignKey
ALTER TABLE "access_requests" DROP CONSTRAINT "access_requests_session_on_vault_fkey";

-- DropIndex
DROP INDEX "agent_sessions_id_organization_id_vault_id_key";

-- DropTable
DROP TABLE "access_requests";

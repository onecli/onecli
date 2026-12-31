-- Removes `demo_sandboxes`: the free hosted demo sandbox a person could
-- start from the CLI. No build from here on reads or writes the table. Rows
-- still in it go with it. The agent sessions they named stay: each ends by
-- itself, like any other.
--
-- Made by `prisma migrate dev`. The lock timeout was added by hand: Prisma
-- writes none. The other statements are Prisma's own.

-- Dropping a foreign key takes a short exclusive lock on the table it points
-- at, `agent_sessions` among them, which every call of an agent session
-- reads. The timeout makes a busy table fail the whole migration, with
-- nothing changed (it runs in one transaction), instead of holding every
-- request behind it.
SET LOCAL lock_timeout = '5s';

-- DropForeignKey
ALTER TABLE "demo_sandboxes" DROP CONSTRAINT "demo_sandboxes_agent_session_id_fkey";

-- DropForeignKey
ALTER TABLE "demo_sandboxes" DROP CONSTRAINT "demo_sandboxes_user_id_fkey";

-- DropForeignKey
ALTER TABLE "demo_sandboxes" DROP CONSTRAINT "demo_sandboxes_vault_in_org_fkey";

-- DropTable
DROP TABLE "demo_sandboxes";

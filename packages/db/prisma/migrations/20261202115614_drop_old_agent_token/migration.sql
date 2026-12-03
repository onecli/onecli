-- Removes two columns of `agents` that only agents from before 3.0 used.
--
-- `access_token` held each old `aoc_` token as it is. The gateway no longer
-- takes one, so the column and its unique index go, and an agent from before
-- 3.0 connects again to get its own credential (`oc_agent_`).
--
-- `is_default` marked the agent a workspace made for itself. Nothing reads
-- it any more.
--
-- Made by `prisma migrate dev`. The lock timeout and these comments were
-- added by hand: Prisma writes none. The other statements are Prisma's own.

-- Dropping the index and the columns each take a short exclusive lock on
-- `agents`, which the gateway reads on every request. The timeout makes a
-- busy table fail the whole migration, with nothing changed (it runs in one
-- transaction), instead of holding every request behind it.
SET LOCAL lock_timeout = '5s';

-- DropIndex
DROP INDEX "agents_access_token_key";

-- AlterTable
ALTER TABLE "agents" DROP COLUMN "access_token",
DROP COLUMN "is_default";

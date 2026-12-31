-- Every audit row of a vault names the vault's organization too, so the
-- audit page can read through (organization_id, created_at) alone. The API
-- writer fills it from this release on. This fills it on the rows written
-- before.
--
-- Not the last run. The servers of the release before keep writing rows
-- with no organization while this deploys, and this file never runs again.
-- So the release that makes the page read (organization_id, created_at)
-- alone first ships a migration with this same block (the schema says so
-- beside that index). That run also fills a row an old server committed
-- late, after this walk had passed its moment.
--
-- Batched: at most 5000 rows per transaction, a vault at a time. Each batch
-- walks (vault_id, created_at) from where the last one ended, so a vault is
-- read once, however large. No lock is held on more than 5000 rows. A run
-- stopped halfway leaves the done rows done.
--
-- What a run costs: it reads every vault's rows through that index once,
-- the done ones too, so a rerun costs about what the first run did, less
-- the writes. Measured with reads and writes going on: about 15 seconds
-- on 70 thousand rows and 4000 vaults, about two minutes on 3 million
-- rows with half a million to fill.
--
-- COMMIT inside DO needs the block to run outside a transaction. Prisma
-- skips its wrapping transaction only for a file of one statement, so this
-- file must stay one statement.
--
-- Made by `prisma migrate dev --create-only` (no schema change). Written by
-- hand.
DO $$
DECLARE
  vault RECORD;
  moved INTEGER;
  reached TIMESTAMP(3);
BEGIN
  FOR vault IN SELECT "id", "organization_id" FROM "vaults" ORDER BY "id" LOOP
    reached := '-infinity';
    LOOP
      WITH "batch" AS (
        SELECT "id", "created_at" FROM "audit_logs"
         WHERE "vault_id" = vault."id"
           AND "organization_id" IS NULL
           AND "created_at" >= reached
         ORDER BY "created_at"
         LIMIT 5000
      ), "done" AS (
        UPDATE "audit_logs" a
           SET "organization_id" = vault."organization_id"
          FROM "batch"
         WHERE a."id" = "batch"."id"
        RETURNING "batch"."created_at"
      )
      SELECT count(*), max("created_at") INTO moved, reached FROM "done";
      COMMIT;
      EXIT WHEN moved = 0;
    END LOOP;
  END LOOP;
END
$$;

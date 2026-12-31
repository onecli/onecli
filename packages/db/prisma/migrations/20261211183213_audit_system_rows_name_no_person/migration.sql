-- A system row names no person: the old rows.
--
-- A server of the release before identities wrote a system row with a
-- person in the user columns: the owner of what the platform acted on, not
-- someone who acted. No read shows them (a system row is read as the
-- system, whatever the user columns hold), so they are cleared, and the
-- rule the previous migration added for new rows is checked on every row.
--
-- What moves: such a row no longer goes with that person's account when
-- the account is deleted. It stays with its vault or organization, and goes
-- with them.
--
-- One statement, not batches. Audit rows are never updated, so the row
-- locks it takes can only hold up a delete of those same rows, for the
-- length of one pass. It runs in the same transaction as the check, and the
-- previous migration already holds new rows to the rule, so no row can come
-- between the two.
--
-- Neither statement stops a read or a write of the table. The update takes
-- ROW EXCLUSIVE, and `VALIDATE CONSTRAINT` takes SHARE UPDATE EXCLUSIVE,
-- which only conflicts with schema changes and with VACUUM.
--
-- Each statement reads the whole table once. Measured on 3 million rows:
-- 10 to 20 seconds for the two, with reads and writes going on. No lock timeout is set:
-- neither statement waits on a lock a request holds for long.
--
-- Made by `prisma migrate dev --create-only` (no schema change). Written by
-- hand.
UPDATE "audit_logs"
   SET "user_id" = NULL, "user_email" = NULL
 WHERE "actor_kind" = 'system'
   AND "user_id" IS NOT NULL;

ALTER TABLE "audit_logs" VALIDATE CONSTRAINT "audit_logs_system_names_no_person_check";

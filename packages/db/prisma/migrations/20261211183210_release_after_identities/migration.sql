-- What the identities and devices releases left for the release after.
--
-- Each of them kept a rule out of its own migration because the servers of
-- the release before still broke it while the deploy rolled. No server of
-- those releases runs now, so the rules are added here:
--
--   1. Keys the old servers made during those deploys: a managing key that
--      holds only `use` (identities), and a live `cli_login` key, the one
--      `onecli login` made before device keys (devices). Each is revoked,
--      and the sessions it started end, as they do when a person revokes a
--      key. `use` is then dropped from every key. The same statements as
--      the two migrations, so a database they already swept is not changed.
--   2. Which permissions a key may hold, as a rule of the table: a managing
--      key `manage` and `approve`, a device key `manage` only. Any other
--      word is refused, so a stray writer fails loudly instead of making a
--      key with a permission nothing honours.
--   3. `managing_keys.agent_kind` goes. It was a label of `cli_login` keys,
--      and no build reads it: every read of the table names its columns.
--   4. "A system row names no person", for new audit rows. The old rows are
--      moved, and the rule checked on them, by the next migration, which
--      holds no lock that stops a read or a write.
--
-- This file was made by `prisma migrate dev --create-only`. Prisma's one
-- statement is the column drop of part 3. The rest was added by hand.
--
-- `audit_logs` is taken last, as the identities migration says why: the
-- application writes its audit row last, inside the transaction of the
-- work. The timeout makes a busy table fail the whole migration, with
-- nothing changed (it runs in one transaction), instead of holding every
-- request behind it. While it waits for `audit_logs`, it already holds the
-- two key tables, so key checks wait too, for 5 seconds at most. Kept so:
-- taking `audit_logs` first would hold up every audit write behind the key
-- tables instead, and risk the deadlock described below.
SET LOCAL lock_timeout = '5s';

-- The order: managing keys, then agent sessions, then identity auth keys.
-- A key revoke takes managing keys, then sessions, as this file does. The
-- writers that take identity auth keys (a device sign-out, a machine
-- deleted, an auth key revoked, a member's devices removed) take them
-- before sessions, but end only sessions an identity started. Part 1 ends
-- only sessions a managing key started. The application writes a key's
-- session with a person and no identity (`starterColumns` in
-- agent-session-service.ts), and a CHECK keeps a session from naming a
-- person and an identity both. So none of them waits on a row this file
-- holds.
--
-- One writer can still meet it: a vault deletion ends the vault's sessions
-- and then turns off keys. It can deadlock with this file only on a session
-- of a key part 1 sweeps, which the earlier migrations already swept, so
-- almost never. PostgreSQL then fails one side. If it fails this file,
-- nothing changed: mark it rolled back and deploy again, as for a busy lock.
--
-- `managing_keys` first, whole, in the mode part 2 needs anyway. Otherwise
-- a request that marks its key used would hold the table while it waits
-- for a row part 1 updates, and this file wait for the table: a deadlock,
-- which a live run under load hit. Taken first, a request only waits.
LOCK TABLE "managing_keys" IN ACCESS EXCLUSIVE MODE;

-- 1. The keys. The sessions first, while the keys are still live. Each is
-- ended inside its key's own organization.

UPDATE "agent_sessions" s
   SET "ended_at" = (now() AT TIME ZONE 'utc')
  FROM "managing_keys" k
 WHERE (k."permissions" = ARRAY['use']::text[]
        OR (k."created_via" = 'cli_login' AND k."revoked_at" IS NULL))
   AND s."started_by_key_id" = k."id"
   AND s."organization_id" = k."organization_id"
   AND s."ended_at" IS NULL;

UPDATE "managing_keys"
   SET "revoked_at" = (now() AT TIME ZONE 'utc')
 WHERE ("permissions" = ARRAY['use']::text[] OR "created_via" = 'cli_login')
   AND "revoked_at" IS NULL;

UPDATE "managing_keys"
   SET "permissions" = array_remove("permissions", 'use')
 WHERE 'use' = ANY("permissions");

-- 2 and 3. One statement for each table, so it is read once. Both tables
-- are small: the CHECKs are checked on every row at once.
-- `identity_auth_keys` is taken here, after the sessions, as the writers
-- above take it.

ALTER TABLE "managing_keys"
  DROP COLUMN "agent_kind",
  ADD CONSTRAINT "managing_keys_known_permissions_check"
    CHECK ("permissions" <@ ARRAY['manage', 'approve']::text[]);

ALTER TABLE "identity_auth_keys"
  ADD CONSTRAINT "identity_auth_keys_known_permissions_check"
    CHECK ("permissions" <@ ARRAY['manage']::text[]);

-- 4. Last. `NOT VALID`: the table is large, and the rule is not checked on
-- the rows already there, so the short exclusive lock this takes is not
-- held through a scan. Every row written from here on is held to it.
ALTER TABLE "audit_logs"
  ADD CONSTRAINT "audit_logs_system_names_no_person_check"
    CHECK ("actor_kind" <> 'system' OR "user_id" IS NULL) NOT VALID;

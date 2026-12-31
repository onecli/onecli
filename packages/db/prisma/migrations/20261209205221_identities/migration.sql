-- Identities.
--
-- An identity holds auth keys (`oc_auth_`) and starts agent sessions, and
-- nothing else. It has one owner: a vault, or a person (their computer).
-- This migration makes its two tables, lets an agent session and an audit
-- row name an identity, and removes the `use` permission of managing keys,
-- which the identity replaces.
--
-- What it moves: a managing key whose only permission is `use` is revoked,
-- and the sessions it started end, as they do when a person revokes a key.
-- `use` is then dropped from every key (part 1). No audit row is changed.
--
-- This file was made by `prisma migrate dev --create-only`. Its statements
-- are Prisma's own, put in the order below, with the CHECKs, the partial
-- unique indexes and the row move added, the way
-- `20261207194257_services_agent_sessions` did. The proof is the drift
-- check: after this migration, `prisma migrate diff` against the schema
-- reports no difference.
--
-- The servers of the release before keep serving while this runs and for
-- some minutes after. So every rule added here is one their writes already
-- keep: they never write the new columns, they write a system row with its
-- `system_actor` and a person's row without one, and both with a person in
-- the user columns. The one rule they break, "a system row names no
-- person", is not added here. They also read the user columns of every
-- audit row as required, so the old system rows keep the owner they carry.
--
-- `audit_logs` is taken last. The application writes its audit row last,
-- inside the transaction of the work, so a migration that holds
-- `audit_logs` and then asks for the table of that work is in a deadlock
-- with it. The timeout makes a busy table fail the whole migration, with
-- nothing changed (it runs in one transaction), instead of holding every
-- request behind it.
SET LOCAL lock_timeout = '5s';

-- 1. The `use` permission goes. Row locks only, before any table is locked.
--
-- The sessions first, while the keys still say `use`. Each is ended inside
-- its key's own organization.

UPDATE "agent_sessions" s
   SET "ended_at" = (now() AT TIME ZONE 'utc')
  FROM "managing_keys" k
 WHERE k."permissions" = ARRAY['use']::text[]
   AND s."started_by_key_id" = k."id"
   AND s."organization_id" = k."organization_id"
   AND s."ended_at" IS NULL;

UPDATE "managing_keys"
   SET "revoked_at" = (now() AT TIME ZONE 'utc')
 WHERE "permissions" = ARRAY['use']::text[]
   AND "revoked_at" IS NULL;

UPDATE "managing_keys"
   SET "permissions" = array_remove("permissions", 'use')
 WHERE 'use' = ANY("permissions");

-- 2. The new tables. Prisma's own statements.

-- CreateTable
CREATE TABLE "identities" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "vault_id" TEXT,
    "user_id" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "disabled_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "created_by_user_id" TEXT,
    "created_by_key_id" TEXT,
    "last_used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "identities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "identity_auth_keys" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "identity_id" TEXT NOT NULL,
    "token_id" TEXT NOT NULL,
    "secret_hash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "last_used_at" TIMESTAMP(3),
    "created_by_user_id" TEXT,
    "created_by_key_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "identity_auth_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "identities_vault_id_created_at_id_idx" ON "identities"("vault_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "identities_organization_id_user_id_idx" ON "identities"("organization_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "identities_id_organization_id_key" ON "identities"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "identity_auth_keys_token_id_key" ON "identity_auth_keys"("token_id");

-- CreateIndex
CREATE UNIQUE INDEX "identity_auth_keys_secret_hash_key" ON "identity_auth_keys"("secret_hash");

-- CreateIndex
CREATE INDEX "identity_auth_keys_identity_id_created_at_id_idx" ON "identity_auth_keys"("identity_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "identity_auth_keys_created_by_key_id_idx" ON "identity_auth_keys"("created_by_key_id");

-- An identity has exactly one owner: a vault, or a person. Prisma cannot
-- say this.
ALTER TABLE "identities" ADD CONSTRAINT "identities_one_owner_check"
  CHECK (num_nonnulls("vault_id", "user_id") = 1);

-- A live identity's name is unique among its owner's, and a live auth
-- key's among its identity's. A deleted identity and a revoked key keep
-- their names as a record, and free them. Prisma cannot say a partial
-- index.
CREATE UNIQUE INDEX "identities_vault_id_name_live_key"
  ON "identities"("vault_id", "name")
  WHERE "deleted_at" IS NULL AND "vault_id" IS NOT NULL;
CREATE UNIQUE INDEX "identities_organization_id_user_id_name_live_key"
  ON "identities"("organization_id", "user_id", "name")
  WHERE "deleted_at" IS NULL AND "user_id" IS NOT NULL;
CREATE UNIQUE INDEX "identity_auth_keys_identity_id_name_live_key"
  ON "identity_auth_keys"("identity_id", "name")
  WHERE "revoked_at" IS NULL;

-- AddForeignKey
ALTER TABLE "identities" ADD CONSTRAINT "identities_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identities" ADD CONSTRAINT "identities_vault_in_org_fkey" FOREIGN KEY ("vault_id", "organization_id") REFERENCES "vaults"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identities" ADD CONSTRAINT "identities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_auth_keys" ADD CONSTRAINT "identity_auth_keys_identity_in_org_fkey" FOREIGN KEY ("identity_id", "organization_id") REFERENCES "identities"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 3. What the terminal's sign-in remembers until its person approves it.

-- AlterTable
ALTER TABLE "cli_auth_sessions" ADD COLUMN     "computer_name" TEXT,
ADD COLUMN     "identity_auth_key_id" TEXT,
ADD COLUMN     "identity_id" TEXT;

-- 4. An agent session may be started by an identity.

-- AlterTable
ALTER TABLE "agent_sessions" ADD COLUMN     "started_by_auth_key_id" TEXT,
ADD COLUMN     "started_by_identity_id" TEXT;

-- CreateIndex
CREATE INDEX "agent_sessions_started_by_identity_id_created_at_id_idx" ON "agent_sessions"("started_by_identity_id", "created_at", "id");

-- AddForeignKey
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_started_by_identity_id_fkey" FOREIGN KEY ("started_by_identity_id") REFERENCES "identities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A session has one starter at most, a person or an identity, and one key
-- at most, a managing key or an auth key. Prisma cannot say these.
ALTER TABLE "agent_sessions"
  ADD CONSTRAINT "agent_sessions_one_starter_check"
    CHECK (num_nonnulls("started_by_user_id", "started_by_identity_id") <= 1),
  ADD CONSTRAINT "agent_sessions_one_starting_key_check"
    CHECK (num_nonnulls("started_by_key_id", "started_by_auth_key_id") <= 1);

-- 5. An audit row has exactly one actor: a person, the system or an
-- identity. Only a person's row needs a person, so the two user columns
-- become optional. Last, as the head of this file says.

-- AlterTable
ALTER TABLE "audit_logs" ADD COLUMN     "identity_id" TEXT,
ALTER COLUMN "user_id" DROP NOT NULL,
ALTER COLUMN "user_email" DROP NOT NULL;

-- Who may be in a row, by its actor. Prisma cannot say these. One
-- statement, so the table is read once. "A system row names no person" is
-- not here: the servers of the release before still write that shape while
-- a deploy rolls, so it is added by the release after.
ALTER TABLE "audit_logs"
  ADD CONSTRAINT "audit_logs_actor_kind_check"
    CHECK ("actor_kind" IN ('user', 'system', 'identity')),
  ADD CONSTRAINT "audit_logs_user_actor_check"
    CHECK ("actor_kind" <> 'user' OR "user_id" IS NOT NULL),
  ADD CONSTRAINT "audit_logs_system_actor_check"
    CHECK (("actor_kind" = 'system') = ("system_actor" IS NOT NULL)),
  ADD CONSTRAINT "audit_logs_identity_actor_check"
    CHECK (("actor_kind" = 'identity') = ("identity_id" IS NOT NULL)),
  ADD CONSTRAINT "audit_logs_identity_names_no_person_check"
    CHECK ("actor_kind" <> 'identity' OR "user_id" IS NULL),
  ADD CONSTRAINT "audit_logs_user_columns_together_check"
    CHECK (("user_id" IS NULL) = ("user_email" IS NULL));

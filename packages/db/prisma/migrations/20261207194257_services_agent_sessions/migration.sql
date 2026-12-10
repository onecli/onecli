-- Services and agent sessions (plans/services-agent-sessions.md, section 5).
--
-- An agent session replaces the agent: a token for chosen services of one
-- vault, with an end. An item is called a service. This migration makes the
-- three new tables, turns each connected agent into a session, gives the
-- tables and columns that said "agent" or "item" their new names, and drops
-- what nothing reads any more.
--
-- What it moves, in order:
--   2. Each agent becomes an agent session with the same id, so every
--      activity row keeps pointing at it. It keeps its token and its end.
--   3. Each session that still works gets the services its vault lets it
--      use today, so no decision changes on the day.
--   4. Rules that name only an agent are deleted. Left without their agent
--      they would read as "everyone". Every grant rule goes with them: a
--      grant was one agent's rule.
--   5. A person's own vault becomes an ordinary vault named after them.
--
-- Prisma writes a drop and a create for a rename. This file was made by
-- `prisma migrate dev --create-only` and then corrected into renames, with
-- the row moves added, the way Prisma's guide to customizing a migration
-- describes and `20261201134500_rename_tables_v3` did. The proof is the
-- drift check: after this migration, `prisma migrate diff` against the
-- schema reports no difference.
--
-- An exclusive lock an ALTER takes on a table is held until the transaction
-- ends. So the one statement that can take long, the write over old audit
-- rows in part 0b, runs before the first ALTER of a table that requests
-- read, and every statement after that is short. The timeout makes a busy
-- table fail the whole migration, with nothing changed (it runs in one
-- transaction), instead of holding every request behind it.
--
-- Known, and rehearsed on 5,000,000 `request_logs` rows: a transaction that
-- has read or written `request_logs` or `audit_logs` and stays open for
-- longer than the timeout (a long report, say) makes this migration fail,
-- after requests waited those seconds behind the tables it had already
-- altered. Before a deploy, look for one: pg_stat_activity, a transaction
-- older than a few seconds.
-- Taking the two log tables' locks first does not help. The application
-- writes its audit row last, inside the transaction of the work, so a
-- migration that holds `audit_logs` and then asks for the table of that
-- work is in a deadlock with it.
SET LOCAL lock_timeout = '5s';

-- 0. The guard. Every session reaches its services through its vault's
-- access profile. A vault without one was never moved to the 3.0 model, and
-- the code that moved it is gone with this release.

DO $$
DECLARE
  unmoved integer;
BEGIN
  SELECT count(*) INTO unmoved
    FROM "vaults" v
   WHERE NOT EXISTS (
     SELECT 1 FROM "access_profile_vaults" apv
      WHERE apv."vault_id" = v."id" AND apv."organization_id" = v."organization_id");
  IF unmoved > 0 THEN
    RAISE EXCEPTION 'services_agent_sessions: % vault(s) have no access profile, so this database was never moved to the 3.0 vault model. Nothing was changed. Install the release before this one, run its vault move, then upgrade again. If you run prisma yourself, first clear the failed mark: prisma migrate resolve --rolled-back 20261207194257_services_agent_sessions', unmoved;
  END IF;
END $$;

-- A grant rule was one agent's rule: every release wrote it naming one
-- agent, and the 3.0 move refused a vault where a live one named anything
-- else. This release has no grants, so part 4 deletes them all. One that
-- names a person, a group or a vault would be deciding today, and is not
-- deleted behind anyone's back.

DO $$
DECLARE
  odd integer;
BEGIN
  SELECT count(*) INTO odd
    FROM "policy_rules" r
   WHERE r."source" = 'grant'
     AND EXISTS (
       SELECT 1 FROM "policy_rule_identities" i
        WHERE i."rule_id" = r."id" AND i."agent_id" IS NULL);
  IF odd > 0 THEN
    RAISE EXCEPTION 'services_agent_sessions: % grant rule(s) name a person, a group or a vault. No release wrote that shape, and this release deletes every grant rule. Nothing was changed. Delete them, or set their source to custom to keep them as ordinary rules, then upgrade again. If you run prisma yourself, first clear the failed mark: prisma migrate resolve --rolled-back 20261207194257_services_agent_sessions', odd;
  END IF;
END $$;

-- 0b. The one write that can take long goes first, while no table is locked
-- against reading. A platform job that acts on its own authority is now
-- called "system" in the audit log, so "service" means one thing.

UPDATE "audit_logs" SET "actor_kind" = 'system' WHERE "actor_kind" = 'service';

-- 1. The new tables. Prisma's own statements. Their foreign keys are added
-- in part 9, after the rows are in.

-- CreateTable
CREATE TABLE "agent_sessions" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "vault_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "token_id" TEXT NOT NULL,
    "secret_hash" TEXT NOT NULL,
    "kind" TEXT,
    "provider" TEXT,
    "runtime" TEXT,
    "started_by_user_id" TEXT,
    "started_via" TEXT NOT NULL,
    "started_by_key_id" TEXT,
    "expires_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "ended_by_user_id" TEXT,
    "last_used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_session_access" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "secret_id" TEXT,
    "app_connection_id" TEXT,
    "external_source_id" TEXT,
    "added_by_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_session_access_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "access_requests" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "vault_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "secret_id" TEXT,
    "app_connection_id" TEXT,
    "wanted" TEXT,
    "more_seconds" INTEGER,
    "reason" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "decided_by_user_id" TEXT,
    "decided_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "access_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_sessions_token_id_key" ON "agent_sessions"("token_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_sessions_secret_hash_key" ON "agent_sessions"("secret_hash");

-- CreateIndex
CREATE INDEX "agent_sessions_organization_id_created_at_id_idx" ON "agent_sessions"("organization_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "agent_sessions_vault_id_created_at_id_idx" ON "agent_sessions"("vault_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "agent_sessions_started_by_user_id_idx" ON "agent_sessions"("started_by_user_id");

-- CreateIndex
CREATE INDEX "agent_sessions_started_by_key_id_idx" ON "agent_sessions"("started_by_key_id");

-- CreateIndex
CREATE INDEX "agent_sessions_ended_at_idx" ON "agent_sessions"("ended_at");

-- CreateIndex
CREATE INDEX "agent_sessions_expires_at_idx" ON "agent_sessions"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "agent_sessions_id_organization_id_key" ON "agent_sessions"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_sessions_id_organization_id_vault_id_key" ON "agent_sessions"("id", "organization_id", "vault_id");

-- CreateIndex
CREATE INDEX "agent_session_access_organization_id_idx" ON "agent_session_access"("organization_id");

-- CreateIndex
CREATE INDEX "agent_session_access_secret_id_idx" ON "agent_session_access"("secret_id");

-- CreateIndex
CREATE INDEX "agent_session_access_app_connection_id_idx" ON "agent_session_access"("app_connection_id");

-- CreateIndex
CREATE INDEX "agent_session_access_external_source_id_idx" ON "agent_session_access"("external_source_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_session_access_session_id_secret_id_key" ON "agent_session_access"("session_id", "secret_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_session_access_session_id_app_connection_id_key" ON "agent_session_access"("session_id", "app_connection_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_session_access_session_id_external_source_id_key" ON "agent_session_access"("session_id", "external_source_id");

-- CreateIndex
CREATE INDEX "access_requests_organization_id_vault_id_status_idx" ON "access_requests"("organization_id", "vault_id", "status");

-- CreateIndex
CREATE INDEX "access_requests_session_id_idx" ON "access_requests"("session_id");

-- CreateIndex
CREATE INDEX "access_requests_expires_at_idx" ON "access_requests"("expires_at");

-- A row gives a session exactly one thing: a key, an app or a paired
-- password manager. Prisma cannot say this.
ALTER TABLE "agent_session_access" ADD CONSTRAINT "agent_session_access_one_target"
  CHECK (num_nonnulls("secret_id", "app_connection_id", "external_source_id") = 1);

-- What a request may hold, by its kind. Prisma cannot say these either. A
-- `service` request names one service, or what the vault lacks in words
-- (`wanted`). Its service's id goes NULL when the service is deleted, so
-- the check is "at most one", not "exactly one". A `time` request has its
-- seconds and names no service.
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_kind_check"
  CHECK ("kind" IN ('service', 'time'));
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_status_check"
  CHECK ("status" IN ('pending', 'allowed', 'denied', 'expired'));
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_one_service_check"
  CHECK (num_nonnulls("secret_id", "app_connection_id") <= 1);
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_time_check"
  CHECK (("kind" = 'time') = ("more_seconds" IS NOT NULL)
         AND ("more_seconds" IS NULL OR "more_seconds" > 0));
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_time_names_no_service_check"
  CHECK ("kind" = 'service'
         OR num_nonnulls("secret_id", "app_connection_id", "wanted") = 0);

-- 2. Agents become agent sessions.
--
-- A person's own use of a vault from their computer (`managing_key_id` set)
-- is not moved: its credentials last an hour, and the new CLI starts a real
-- session instead.
--
-- An agent keeps working, with its token, when all of these hold: it has a
-- credential that was not stopped, the person who made it can still be read
-- and is still a member of the organization, the key that made it (or made
-- its connect token) was not revoked, and it is attached to its own vault's
-- access profile (an agent that is not gets nothing today, so it must get
-- nothing after). Every other agent becomes an ended session, kept for its
-- history: its token is not copied, so nothing can ever sign in as it.
--
-- The member and the key are this release's rule, applied on the day: a
-- session ends when its starter leaves the organization and when the key
-- that started it is revoked. Until now an agent outlived both. A member
-- who is suspended keeps their sessions: those stop, and work again when
-- the member is restored. For the same reason a session's end is never
-- later than its key's.
--
-- Who started it comes from how its credential was made: a signed-in person
-- (`session`), a person approving the agent's own request (`signup`), a
-- managing key (`key`), or a vault's connect token (`connect`), whose maker
-- is then the starter.

INSERT INTO "agent_sessions" (
  "id", "organization_id", "vault_id", "name", "token_id", "secret_hash",
  "kind", "provider", "runtime",
  "started_by_user_id", "started_via", "started_by_key_id",
  "expires_at", "ended_at", "last_used_at", "created_at")
SELECT
  a."id",
  v."organization_id",
  a."vault_id",
  a."name",
  CASE WHEN live.works THEN c."token_id" ELSE 'ended_' || a."id" END,
  CASE WHEN live.works THEN c."secret_hash" ELSE 'ended_' || a."id" END,
  a."kind",
  a."provider",
  a."runtime",
  u."id",
  CASE
    WHEN c."created_via" = 'key' THEN 'key'
    WHEN c."created_via" = 'signup' THEN 'request'
    WHEN c."created_via" = 'connect' AND ck."id" IS NOT NULL THEN 'key'
    ELSE 'dashboard'
  END,
  -- The key, when it is one of this organization's. Never another's id.
  CASE
    WHEN c."created_via" = 'key' THEN mk."id"
    WHEN c."created_via" = 'connect' THEN ck."id"
  END,
  -- Its own end, or its key's when that is sooner.
  CASE WHEN live.works
       THEN LEAST(c."expires_at", mk."expires_at", ck."expires_at") END,
  CASE WHEN live.works THEN NULL ELSE (now() AT TIME ZONE 'utc') END,
  c."last_used_at",
  a."created_at"
FROM "agents" a
JOIN "vaults" v ON v."id" = a."vault_id"
-- The agent's credential: the one not stopped (an agent holds one at most),
-- else its newest, for the record of who made it.
LEFT JOIN LATERAL (
  SELECT ac.*
    FROM "agent_credentials" ac
   WHERE ac."agent_id" = a."id"
     AND ac."organization_id" = v."organization_id"
     AND ac."created_via" <> 'vault_session'
   ORDER BY (ac."revoked_at" IS NULL) DESC, ac."created_at" DESC
   LIMIT 1
) c ON true
LEFT JOIN "managing_keys" mk
       ON c."created_via" = 'key'
      AND mk."id" = c."created_by"
      AND mk."organization_id" = v."organization_id"
LEFT JOIN "connect_tokens" ct
       ON c."created_via" = 'connect'
      AND ct."token_id" = c."created_by"
      AND ct."organization_id" = v."organization_id"
-- The key that made that connect token, if a key did.
LEFT JOIN "managing_keys" ck
       ON ck."id" = ct."created_by_key_id"
      AND ck."organization_id" = v."organization_id"
LEFT JOIN "users" u
       ON u."id" = CASE c."created_via"
                     WHEN 'key' THEN mk."user_id"
                     WHEN 'connect' THEN ct."created_by_user_id"
                     ELSE c."created_by"
                   END
CROSS JOIN LATERAL (
  SELECT (
    c."id" IS NOT NULL
    AND c."revoked_at" IS NULL
    AND u."id" IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM "organization_members" om
       WHERE om."organization_id" = v."organization_id"
         AND om."user_id" = u."id")
    AND mk."revoked_at" IS NULL
    AND ck."revoked_at" IS NULL
    AND EXISTS (
      SELECT 1
        FROM "access_profile_agents" apa
        JOIN "access_profiles" prof
          ON prof."id" = apa."access_profile_id"
         AND prof."organization_id" = v."organization_id"
        JOIN "access_profile_vaults" apv
          ON apv."access_profile_id" = prof."id"
         AND apv."organization_id" = v."organization_id"
         AND apv."vault_id" = a."vault_id"
       WHERE apa."agent_id" = a."id"
         AND apa."organization_id" = v."organization_id")
  ) AS works
) live
WHERE a."managing_key_id" IS NULL;

-- 3. What each session that was not ended may use: what its vault lets its
-- agents use today.
--
-- Today the gateway gives an agent the vault's own keys and apps that a
-- published "allow" rule hands to the vault's profile (a permission of
-- Allow or Ask), and reads the same rules for what is shared with the vault.
-- These rows list exactly those, so what is injected does not change: the
-- gateway now keeps what the rules pick AND the session lists.
--
-- The rules read here are the ones the gateway loads: the newest published
-- generation of the vault's rules and of its organization's, enabled,
-- `allow`. A rule counts when it names the vault's profile, or a person or
-- a group (the gateway matches those against the vault's own people, which
-- this does not repeat: listing one service too many gives nothing, because
-- the rule still has to pick it).

CREATE TEMPORARY TABLE "_sas_vault_rules" ON COMMIT DROP AS
SELECT apv."vault_id", r."id" AS "rule_id"
  FROM "access_profile_vaults" apv
  JOIN "policy_rules" r
    ON r."status" = 'published'
   AND r."enabled"
   AND r."action" = 'allow'
   AND (
     (r."scope" = 'workspace'
      AND r."vault_id" = apv."vault_id"
      AND r."generation" = (
        SELECT max(g."generation") FROM "policy_rules" g
         WHERE g."vault_id" = apv."vault_id"
           AND g."scope" = 'workspace' AND g."status" = 'published'))
     OR
     (r."scope" = 'organization'
      AND r."organization_id" = apv."organization_id"
      AND r."generation" = (
        SELECT max(g."generation") FROM "policy_rules" g
         WHERE g."organization_id" = apv."organization_id"
           AND g."scope" = 'organization' AND g."status" = 'published'))
   )
 WHERE EXISTS (
         SELECT 1 FROM "agent_sessions" s
          WHERE s."vault_id" = apv."vault_id" AND s."ended_at" IS NULL)
   AND EXISTS (
         SELECT 1 FROM "policy_rule_identities" i
          WHERE i."rule_id" = r."id"
            AND (i."access_profile_id" = apv."access_profile_id"
                 OR i."user_id" IS NOT NULL
                 OR i."group_id" IS NOT NULL));

-- The vault's own keys: named by a rule, or by "every key at this level".
INSERT INTO "agent_session_access" ("id", "organization_id", "session_id", "secret_id", "created_at")
SELECT gen_random_uuid()::text, s."organization_id", s."id", sec."id", (now() AT TIME ZONE 'utc')
  FROM "agent_sessions" s
  JOIN "secrets" sec ON sec."vault_id" = s."vault_id" AND sec."deleted_at" IS NULL
 WHERE s."ended_at" IS NULL
   AND EXISTS (
         SELECT 1
           FROM "_sas_vault_rules" vr
           JOIN "policy_rule_targets" t ON t."rule_id" = vr."rule_id"
          WHERE vr."vault_id" = s."vault_id"
            AND t."kind" = 'secret'
            AND (t."secret_id" = sec."id" OR t."secret_scope" = sec."scope"))
ON CONFLICT DO NOTHING;

-- The vault's own apps: named by a rule, or by "every connection of this
-- app at this level".
INSERT INTO "agent_session_access" ("id", "organization_id", "session_id", "app_connection_id", "created_at")
SELECT gen_random_uuid()::text, s."organization_id", s."id", conn."id", (now() AT TIME ZONE 'utc')
  FROM "agent_sessions" s
  JOIN "app_connections" conn ON conn."vault_id" = s."vault_id" AND conn."deleted_at" IS NULL
 WHERE s."ended_at" IS NULL
   AND EXISTS (
         SELECT 1
           FROM "_sas_vault_rules" vr
           JOIN "policy_rule_targets" t ON t."rule_id" = vr."rule_id"
          WHERE vr."vault_id" = s."vault_id"
            AND ((t."kind" = 'connection' AND t."app_connection_id" = conn."id")
              OR (t."kind" = 'app'
                  AND t."app_provider" = conn."provider"
                  AND t."app_connection_scope" = conn."scope")))
ON CONFLICT DO NOTHING;

-- The organization's keys and apps shared with the vault, or with every
-- vault (a link with no vault).
INSERT INTO "agent_session_access" ("id", "organization_id", "session_id", "secret_id", "created_at")
SELECT gen_random_uuid()::text, s."organization_id", s."id", sec."id", (now() AT TIME ZONE 'utc')
  FROM "agent_sessions" s
  JOIN "item_vault_links" l
    ON l."organization_id" = s."organization_id"
   AND (l."vault_id" = s."vault_id" OR l."vault_id" IS NULL)
  JOIN "secrets" sec
    ON sec."id" = l."secret_id"
   AND sec."organization_id" = s."organization_id"
   AND sec."scope" = 'organization'
   AND sec."vault_id" IS NULL
   AND sec."deleted_at" IS NULL
 WHERE s."ended_at" IS NULL
ON CONFLICT DO NOTHING;

INSERT INTO "agent_session_access" ("id", "organization_id", "session_id", "app_connection_id", "created_at")
SELECT gen_random_uuid()::text, s."organization_id", s."id", conn."id", (now() AT TIME ZONE 'utc')
  FROM "agent_sessions" s
  JOIN "item_vault_links" l
    ON l."organization_id" = s."organization_id"
   AND (l."vault_id" = s."vault_id" OR l."vault_id" IS NULL)
  JOIN "app_connections" conn
    ON conn."id" = l."app_connection_id"
   AND conn."organization_id" = s."organization_id"
   AND conn."scope" = 'organization'
   AND conn."vault_id" IS NULL
   AND conn."deleted_at" IS NULL
 WHERE s."ended_at" IS NULL
ON CONFLICT DO NOTHING;

-- The vault's paired password managers. Today each answers for every agent
-- of its vault.
INSERT INTO "agent_session_access" ("id", "organization_id", "session_id", "external_source_id", "created_at")
SELECT gen_random_uuid()::text, s."organization_id", s."id", src."id", (now() AT TIME ZONE 'utc')
  FROM "agent_sessions" s
  JOIN "external_sources" src ON src."vault_id" = s."vault_id"
 WHERE s."ended_at" IS NULL
ON CONFLICT DO NOTHING;

-- 4. Rules that name an agent.
--
-- The engine reads a rule with no identity as "everyone" when it decides to
-- block or allow. Dropping the agents would leave such a rule with nobody
-- named, so it would start to apply to all. Today a rule that names an
-- agent matches nobody, so deleting it changes no decision. A rule that also
-- names a person, a group or a vault only loses the agent's row.

DELETE FROM "policy_rules" r
 WHERE EXISTS (
         SELECT 1 FROM "policy_rule_identities" i
          WHERE i."rule_id" = r."id" AND i."agent_id" IS NOT NULL)
   AND NOT EXISTS (
         SELECT 1 FROM "policy_rule_identities" i
          WHERE i."rule_id" = r."id" AND i."agent_id" IS NULL);

-- The grants that are left. The delete above took every grant that named
-- its agent, and the guard at the top refused one that names anyone else.
-- So what is left names nobody: its agent was deleted by a release that did
-- not take the rule with it. Such a row reads as "everyone", and after this
-- release nothing would ever remove it.

DELETE FROM "policy_rules" WHERE "source" = 'grant';

DELETE FROM "policy_rule_identities" WHERE "agent_id" IS NOT NULL;

ALTER TABLE "policy_rule_identities" DROP CONSTRAINT "policy_rule_identities_one_principal";
ALTER TABLE "policy_rule_identities" DROP CONSTRAINT "policy_rule_identities_agent_id_fkey";
DROP INDEX "policy_rule_identities_agent_id_idx";
DROP INDEX "policy_rule_identities_rule_id_agent_id_key";
ALTER TABLE "policy_rule_identities" DROP COLUMN "agent_id";
ALTER TABLE "policy_rule_identities" ADD CONSTRAINT "policy_rule_identities_one_principal"
  CHECK (num_nonnulls("user_id", "group_id", "access_profile_id") = 1);

-- 5. A person's own vault becomes an ordinary vault.
--
-- Its person owns it and is recorded as its maker, so the rule for a member
-- who leaves still finds it. "Personal" becomes the name a new
-- organization's first vault is born with (`firstVaultName` in the API):
-- the first word of the person's name and "'s vault". With no name, or a
-- name that is an email address, the part before the `@`. The word is kept
-- to 38 characters, so the whole name fits the 50 a vault's name may have.
--
-- A number is added when the organization already has that name. Two
-- vaults may have the same name (nothing finds a vault by its name), so a
-- number that lands on a name another vault already carries ("Dana's vault
-- 2") is left as it is.

INSERT INTO "vault_access" ("id", "vault_id", "user_id", "role", "created_by_user_id", "created_at", "updated_at")
SELECT gen_random_uuid()::text, v."id", v."personal_user_id", 'owner', v."personal_user_id",
       (now() AT TIME ZONE 'utc'), (now() AT TIME ZONE 'utc')
  FROM "vaults" v
 WHERE v."personal_user_id" IS NOT NULL
ON CONFLICT ("vault_id", "user_id") DO UPDATE SET "role" = 'owner';

UPDATE "vaults" v
   SET "created_by_user_id" = v."personal_user_id",
       "created_by_user_email" = COALESCE(v."created_by_user_email", u."email")
  FROM "users" u
 WHERE u."id" = v."personal_user_id"
   AND v."created_by_user_id" IS NULL;

WITH named AS (
  SELECT v."id",
         v."organization_id",
         v."created_at",
         COALESCE(w.word || '''s vault', 'Vault') AS base
    FROM "vaults" v
    JOIN "users" u ON u."id" = v."personal_user_id"
   CROSS JOIN LATERAL (
     SELECT left(
              COALESCE(
                NULLIF(split_part((regexp_match(u."name", '\S+'))[1], '@', 1), ''),
                NULLIF(split_part((regexp_match(u."email", '\S+'))[1], '@', 1), '')),
              38) AS word
   ) w
), numbered AS (
  SELECT n."id",
         n.base,
         row_number() OVER (
           PARTITION BY n."organization_id", lower(n.base)
           ORDER BY n."created_at", n."id")
         + (SELECT count(*) FROM "vaults" o
             WHERE o."organization_id" = n."organization_id"
               AND o."personal_user_id" IS NULL
               AND lower(o."name") = lower(n.base)) AS nth
    FROM named n
)
UPDATE "vaults" v
   SET "name" = CASE WHEN numbered.nth = 1 THEN numbered.base
                     ELSE numbered.base || ' ' || numbered.nth END
  FROM numbered
 WHERE numbered."id" = v."id";

ALTER TABLE "vaults" DROP CONSTRAINT "vaults_personal_user_id_fkey";
DROP INDEX "vaults_organization_id_personal_user_id_key";
ALTER TABLE "vaults" DROP COLUMN "personal_user_id";

-- 6. Names. No row is read or written from here to part 8.

ALTER TABLE "agent_signups" RENAME TO "agent_session_requests";
ALTER TABLE "signup_throttles" RENAME TO "agent_session_request_throttles";
ALTER TABLE "item_versions" RENAME TO "service_versions";
ALTER TABLE "item_vault_links" RENAME TO "service_vault_links";

ALTER TABLE "agent_session_requests" RENAME COLUMN "agent_id" TO "session_id";
ALTER TABLE "service_vault_links" RENAME COLUMN "item_scope" TO "service_scope";
ALTER TABLE "request_logs" RENAME COLUMN "agent_id" TO "agent_session_id";
ALTER TABLE "request_logs" RENAME COLUMN "item_ids" TO "service_ids";
ALTER TABLE "credit_events" RENAME COLUMN "agent_id" TO "agent_session_id";
ALTER TABLE "credit_usage" RENAME COLUMN "agent_id" TO "agent_session_id";
ALTER TABLE "audit_logs" RENAME COLUMN "service" TO "resource";
ALTER TABLE "audit_logs" RENAME COLUMN "service_actor" TO "system_actor";
ALTER TABLE "organizations" RENAME COLUMN "max_agents_override" TO "max_live_sessions_override";
ALTER TABLE "llm_device_sign_ins" RENAME COLUMN "item_id" TO "service_id";

-- Primary keys, foreign keys, indexes and checks, to the names Prisma
-- expects for the new tables and columns.

ALTER TABLE "agent_session_requests" RENAME CONSTRAINT "agent_signups_pkey" TO "agent_session_requests_pkey";
ALTER INDEX "agent_signups_user_code_hash_key" RENAME TO "agent_session_requests_user_code_hash_key";
ALTER INDEX "agent_signups_expires_at_idx" RENAME TO "agent_session_requests_expires_at_idx";

ALTER TABLE "agent_session_request_throttles" RENAME CONSTRAINT "signup_throttles_pkey" TO "agent_session_request_throttles_pkey";
ALTER INDEX "signup_throttles_window_start_idx" RENAME TO "agent_session_request_throttles_window_start_idx";

ALTER TABLE "service_versions" RENAME CONSTRAINT "item_versions_pkey" TO "service_versions_pkey";
ALTER TABLE "service_versions" RENAME CONSTRAINT "item_versions_organization_id_fkey" TO "service_versions_organization_id_fkey";
ALTER TABLE "service_versions" RENAME CONSTRAINT "item_versions_secret_id_fkey" TO "service_versions_secret_id_fkey";
ALTER TABLE "service_versions" RENAME CONSTRAINT "item_versions_created_by_user_id_fkey" TO "service_versions_created_by_user_id_fkey";
ALTER INDEX "item_versions_organization_id_idx" RENAME TO "service_versions_organization_id_idx";
ALTER INDEX "item_versions_secret_id_version_key" RENAME TO "service_versions_secret_id_version_key";

ALTER TABLE "service_vault_links" RENAME CONSTRAINT "item_vault_links_pkey" TO "service_vault_links_pkey";
ALTER TABLE "service_vault_links" RENAME CONSTRAINT "item_vault_links_organization_id_fkey" TO "service_vault_links_organization_id_fkey";
ALTER TABLE "service_vault_links" RENAME CONSTRAINT "item_vault_links_secret_in_org_fkey" TO "service_vault_links_secret_in_org_fkey";
ALTER TABLE "service_vault_links" RENAME CONSTRAINT "item_vault_links_app_connection_in_org_fkey" TO "service_vault_links_app_connection_in_org_fkey";
ALTER TABLE "service_vault_links" RENAME CONSTRAINT "item_vault_links_vault_in_org_fkey" TO "service_vault_links_vault_in_org_fkey";
ALTER TABLE "service_vault_links" RENAME CONSTRAINT "item_vault_links_created_by_user_id_fkey" TO "service_vault_links_created_by_user_id_fkey";
ALTER TABLE "service_vault_links" RENAME CONSTRAINT "item_vault_links_item_scope_check" TO "service_vault_links_service_scope_check";
ALTER TABLE "service_vault_links" RENAME CONSTRAINT "item_vault_links_one_item_check" TO "service_vault_links_one_service_check";
ALTER INDEX "item_vault_links_organization_id_idx" RENAME TO "service_vault_links_organization_id_idx";
ALTER INDEX "item_vault_links_vault_id_idx" RENAME TO "service_vault_links_vault_id_idx";
ALTER INDEX "item_vault_links_secret_vault_key" RENAME TO "service_vault_links_secret_vault_key";
ALTER INDEX "item_vault_links_secret_all_vaults_key" RENAME TO "service_vault_links_secret_all_vaults_key";
ALTER INDEX "item_vault_links_app_connection_vault_key" RENAME TO "service_vault_links_app_connection_vault_key";
ALTER INDEX "item_vault_links_app_connection_all_vaults_key" RENAME TO "service_vault_links_app_connection_all_vaults_key";

ALTER INDEX "request_logs_item_ids_idx" RENAME TO "request_logs_service_ids_idx";
ALTER INDEX "credit_usage_organization_id_vault_id_agent_id_period_start_key" RENAME TO "credit_usage_organization_id_vault_id_agent_session_id_peri_key";

-- 7. What the approval of an agent session request chose, and the sandbox's
-- session.

ALTER TABLE "agent_session_requests"
  ADD COLUMN "service_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "source_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "session_expires_at" TIMESTAMP(3);

-- An agent need not say where it runs.
ALTER TABLE "agent_session_requests" ALTER COLUMN "runtime" DROP NOT NULL;

-- A sandbox's agent became a session with the same id. One whose agent was
-- not moved reads as ended, which is what an empty value means.
ALTER TABLE "demo_sandboxes" DROP CONSTRAINT "demo_sandboxes_agent_id_fkey";
ALTER TABLE "demo_sandboxes" RENAME COLUMN "agent_id" TO "agent_session_id";
ALTER TABLE "demo_sandboxes" RENAME COLUMN "agent_name" TO "agent_session_name";
UPDATE "demo_sandboxes" d
   SET "agent_session_id" = NULL
 WHERE d."agent_session_id" IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM "agent_sessions" s WHERE s."id" = d."agent_session_id");

-- 8. What nothing reads any more.

-- The session is the credential now, and `agent_session_id` names it.
ALTER TABLE "request_logs" DROP COLUMN "credential_id";

DROP TABLE "access_profile_agents";
DROP TABLE "agent_credentials";
DROP TABLE "connect_tokens";
DROP TABLE "agents";
DROP TABLE "data_move_origins";

-- 9. Foreign keys of the new tables. Prisma's own statements.

-- AddForeignKey
ALTER TABLE "demo_sandboxes" ADD CONSTRAINT "demo_sandboxes_agent_session_id_fkey" FOREIGN KEY ("agent_session_id") REFERENCES "agent_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_vault_in_org_fkey" FOREIGN KEY ("vault_id", "organization_id") REFERENCES "vaults"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_started_by_user_id_fkey" FOREIGN KEY ("started_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_session_access" ADD CONSTRAINT "agent_session_access_session_in_org_fkey" FOREIGN KEY ("session_id", "organization_id") REFERENCES "agent_sessions"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_session_access" ADD CONSTRAINT "agent_session_access_secret_id_fkey" FOREIGN KEY ("secret_id") REFERENCES "secrets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_session_access" ADD CONSTRAINT "agent_session_access_app_connection_id_fkey" FOREIGN KEY ("app_connection_id") REFERENCES "app_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_session_access" ADD CONSTRAINT "agent_session_access_external_source_id_fkey" FOREIGN KEY ("external_source_id") REFERENCES "external_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_session_on_vault_fkey" FOREIGN KEY ("session_id", "organization_id", "vault_id") REFERENCES "agent_sessions"("id", "organization_id", "vault_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_secret_id_fkey" FOREIGN KEY ("secret_id") REFERENCES "secrets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "access_requests" ADD CONSTRAINT "access_requests_app_connection_id_fkey" FOREIGN KEY ("app_connection_id") REFERENCES "app_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;

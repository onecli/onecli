-- Devices: `onecli login` makes one device key.
--
-- A sign-in used to make two keys for a person's computer: an auth key
-- (`oc_auth_`) and a managing key (`created_via = 'cli_login'`). It now makes
-- one device key (`oc_device_`) for the person's device, stored in
-- `identity_auth_keys` beside the machines' auth keys, with the rights it
-- carries as its person (`permissions`) and the agent that signed in
-- (`agent_kind`).
--
-- What it moves: every key a sign-in made before is turned off, so every
-- terminal signs in again with a release that holds a device key.
--
--   1. A live `cli_login` managing key is revoked, and the sessions it
--      started end, as they do when a person revokes a key.
--   2. A live auth key of a person's device is revoked. Its sessions keep
--      running, as they do when a person revokes an auth key: they end when
--      they run out or when the device is signed out.
--
-- No audit row is changed. The devices themselves stay: the next sign-in on
-- the same terminal keeps its device.
--
-- This file was made by `prisma migrate dev --create-only`, with the row
-- moves added after Prisma's statement. The servers of the release before
-- keep serving while this runs and for some minutes after: they never write
-- the new columns, and a key one of them makes in that window is refused by
-- the new release on its family, never by this migration.

-- AlterTable
ALTER TABLE "identity_auth_keys" ADD COLUMN     "agent_kind" TEXT,
ADD COLUMN     "permissions" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- 1. The sign-in's managing keys. The sessions first, while the keys are
-- still live. Each is ended inside its key's own organization.
UPDATE "agent_sessions" s
   SET "ended_at" = (now() AT TIME ZONE 'utc')
  FROM "managing_keys" k
 WHERE k."created_via" = 'cli_login'
   AND k."revoked_at" IS NULL
   AND s."started_by_key_id" = k."id"
   AND s."organization_id" = k."organization_id"
   AND s."ended_at" IS NULL;

UPDATE "managing_keys"
   SET "revoked_at" = (now() AT TIME ZONE 'utc')
 WHERE "created_via" = 'cli_login'
   AND "revoked_at" IS NULL;

-- 2. The auth keys of a person's devices.
UPDATE "identity_auth_keys" a
   SET "revoked_at" = (now() AT TIME ZONE 'utc')
  FROM "identities" i
 WHERE a."identity_id" = i."id"
   AND a."organization_id" = i."organization_id"
   AND i."user_id" IS NOT NULL
   AND a."revoked_at" IS NULL;

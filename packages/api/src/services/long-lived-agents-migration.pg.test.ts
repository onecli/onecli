import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// `@onecli/db` connects where DATABASE_URL points when it loads, so the pin
// is hoisted.
vi.hoisted(() => {
  const proofUrl = process.env.POLICY_PROOF_DATABASE_URL;
  if (proofUrl) process.env.DATABASE_URL = proofUrl;
});

import { db, type Prisma } from "@onecli/db";
import { migrationReplay } from "../testing/migration-replay.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * Proof for `20261220184750_long_lived_agents`, on REAL PostgreSQL, on the
 * rows an upgrading database has: each sign-up keeps its own key's id and
 * hash, a claimed one says it made a device, one whose key is gone goes,
 * the request flow's table and counters go, every key keeps its end, and a
 * sign-up the API before it writes during the rollout gets the new shape.
 *
 * The suite works on the database as it was the moment before
 * (`testing/migration-replay.ts`): every earlier migration, replayed into a
 * schema of its own. Nothing reaches the tables the other proof suites use.
 */

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = "20261220184750_long_lived_agents";
const SCHEMA = "long_lived_agents_proof";

type Tx = Prisma.TransactionClient;

const { build, drop, onOldShape, migrate } = migrationReplay<Tx>(
  db,
  PROOF_URL ?? "",
  MIGRATION,
  SCHEMA,
);

const END = "2027-03-19T00:00:00.000Z";

/** A device of `user` in `org`, and its device key. */
const deviceWithKey = (n: string, org: string, user: string): string[] => [
  `INSERT INTO "identities" ("id", "organization_id", "user_id", "name")
   VALUES ('device-${n}', '${org}', '${user}', 'Device ${n}')`,
  `INSERT INTO "identity_auth_keys"
     ("id", "organization_id", "identity_id", "token_id", "secret_hash", "name", "expires_at")
   VALUES ('key-${n}', '${org}', 'device-${n}', 'tokenid0000${n}', 'hash-${n}',
           'onecli signup', '${END}')`,
];

/**
 * A person with their organization and vault, and three sign-ups: one
 * unclaimed (its key in its own account), one claimed (its key moved to
 * the person's device), and one whose key went with its account. Then a
 * request of the old flow and the counters of both flows.
 */
const ROWS: string[] = [
  `INSERT INTO "users" ("id", "email", "external_auth_id", "updated_at")
   VALUES ('user', 'dana@example.com', 'user', now()),
          ('placeholder', 'p@unclaimed.invalid', 'signup-open', now())`,
  `INSERT INTO "organizations" ("id", "name", "slug", "updated_at")
   VALUES ('org', 'org', 'org', now()),
          ('unclaimed', 'unclaimed', 'unclaimed', now())`,
  `INSERT INTO "vaults" ("id", "organization_id", "updated_at")
   VALUES ('vault', 'org', now())`,
  ...deviceWithKey("1", "unclaimed", "placeholder"),
  ...deviceWithKey("2", "org", "user"),
  `INSERT INTO "signups"
     ("id", "claim_token_hash", "code_hash", "device_key_id", "organization_id",
      "placeholder_user_id", "status", "expires_at")
   VALUES ('open', 'claim-1', 'code-1', 'key-1', 'unclaimed', 'placeholder',
           'unclaimed', now() + interval '7 days')`,
  `INSERT INTO "signups"
     ("id", "claim_token_hash", "code_hash", "device_key_id", "status",
      "claimed_at", "claimed_by_user_id", "claimed_organization_id",
      "claimed_vault_id", "expires_at")
   VALUES ('claimed', 'claim-2', 'code-2', 'key-2', 'claimed', now(), 'user',
           'org', 'vault', now() + interval '30 days')`,
  `INSERT INTO "signups"
     ("id", "claim_token_hash", "code_hash", "device_key_id", "status", "expires_at")
   VALUES ('keyless', 'claim-3', 'code-3', 'key-gone', 'unclaimed',
           now() + interval '1 day')`,
  `INSERT INTO "agent_session_requests"
     ("id", "user_code_hash", "poll_token_hash", "expires_at")
   VALUES ('request', 'user-code', 'poll-token', now() + interval '15 minutes')`,
  `INSERT INTO "agent_session_request_throttles" ("key", "window_start", "count")
   VALUES ('address:203.0.113.1', now(), 3),
          ('person:user', now(), 1),
          ('signup-from:hash', now(), 2),
          ('signup-code:user', now(), 1)`,
];

const fill = async (tx: Tx) => {
  for (const statement of ROWS) await tx.$executeRawUnsafe(statement);
};

const rowsOf = <T>(tx: Tx, sql: string): Promise<T[]> =>
  tx.$queryRawUnsafe<T[]>(sql);

const tableExists = async (tx: Tx, table: string): Promise<boolean> => {
  const rows = await rowsOf<{ n: number }>(
    tx,
    `SELECT count(*)::int AS n FROM pg_tables
      WHERE schemaname = '${SCHEMA}' AND tablename = '${table}'`,
  );
  return (rows[0]?.n ?? 0) > 0;
};

describe.skipIf(!PROOF_URL)(
  "long_lived_agents migration (real PostgreSQL)",
  () => {
    beforeAll(build, 180_000);
    afterAll(drop);

    it("keeps each sign-up's own key, and drops the request flow", async () => {
      await onOldShape(async (tx) => {
        await fill(tx);
        expect(await tableExists(tx, "agent_session_requests")).toBe(true);

        await migrate(tx);

        // Each sign-up names its key by the token's id and hash, says whose
        // computer it was (a person's: the only kind there was), and a
        // claimed one made a device. The one whose key is gone went.
        expect(
          await rowsOf(
            tx,
            `SELECT "id", "key_token_id", "key_secret_hash", "computer",
                  "claimed_as", "replace_key_id"
             FROM "signups" ORDER BY "id"`,
          ),
        ).toEqual([
          {
            id: "claimed",
            key_token_id: "tokenid00002",
            key_secret_hash: "hash-2",
            computer: "person",
            claimed_as: "device",
            replace_key_id: null,
          },
          {
            id: "open",
            key_token_id: "tokenid00001",
            key_secret_hash: "hash-1",
            computer: "person",
            claimed_as: null,
            replace_key_id: null,
          },
        ]);
        // Every key keeps the end it had: only new machine keys have none.
        expect(
          await rowsOf<{ id: string; expires_at: Date }>(
            tx,
            `SELECT "id", "expires_at" FROM "identity_auth_keys" ORDER BY "id"`,
          ),
        ).toEqual([
          { id: "key-1", expires_at: new Date(END) },
          { id: "key-2", expires_at: new Date(END) },
        ]);
        // The request flow's table and counters are gone. The sign-up's own
        // counters stay.
        expect(await tableExists(tx, "agent_session_requests")).toBe(false);
        expect(
          await rowsOf(
            tx,
            `SELECT "key" FROM "agent_session_request_throttles" ORDER BY "key" COLLATE "C"`,
          ),
        ).toEqual([{ key: "signup-code:user" }, { key: "signup-from:hash" }]);
      });
    });

    it("lets a key have no end, and a sign-up name one key once", async () => {
      await onOldShape(async (tx) => {
        await fill(tx);
        await migrate(tx);
        await tx.$executeRawUnsafe(
          `UPDATE "identity_auth_keys" SET "expires_at" = NULL WHERE "id" = 'key-2'`,
        );
        // Two sign-ups never share a key, nor a key waiting to replace one.
        await expect(
          tx.$executeRawUnsafe(
            `UPDATE "signups" SET "key_token_id" = 'tokenid00002' WHERE "id" = 'open'`,
          ),
        ).rejects.toThrow(/23505|already exists/);
      });
    });

    // The API before this one runs for a few minutes after the migration:
    // it makes a sign-up with only its key's row id, and claims as a device.
    it("fills what the API before it writes, during the rollout", async () => {
      await onOldShape(async (tx) => {
        await fill(tx);
        await migrate(tx);
        for (const statement of deviceWithKey("3", "unclaimed", "placeholder"))
          await tx.$executeRawUnsafe(statement);
        await tx.$executeRawUnsafe(
          `INSERT INTO "signups"
             ("id", "claim_token_hash", "code_hash", "device_key_id", "status", "expires_at")
           VALUES ('old-api', 'claim-4', 'code-4', 'key-3', 'unclaimed',
                   now() + interval '7 days')`,
        );
        await tx.$executeRawUnsafe(
          `UPDATE "signups" SET "status" = 'claimed' WHERE "id" = 'old-api'`,
        );
        // The new API writes its own columns: the trigger leaves them be.
        await tx.$executeRawUnsafe(
          `INSERT INTO "signups"
             ("id", "claim_token_hash", "code_hash", "device_key_id",
              "key_token_id", "key_secret_hash", "computer", "status",
              "claimed_as", "expires_at")
           VALUES ('new-api', 'claim-5', 'code-5', 'key-new', 'tokenid0new',
                   'hash-new', 'agent', 'claimed', 'machine',
                   now() + interval '30 days')`,
        );
        expect(
          await rowsOf(
            tx,
            `SELECT "id", "key_token_id", "key_secret_hash", "claimed_as"
               FROM "signups" WHERE "id" IN ('old-api', 'new-api') ORDER BY "id"`,
          ),
        ).toEqual([
          {
            id: "new-api",
            key_token_id: "tokenid0new",
            key_secret_hash: "hash-new",
            claimed_as: "machine",
          },
          {
            id: "old-api",
            key_token_id: "tokenid00003",
            key_secret_hash: "hash-3",
            claimed_as: "device",
          },
        ]);
      });
    });
  },
);

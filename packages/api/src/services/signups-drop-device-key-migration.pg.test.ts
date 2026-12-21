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
 * Proof for `20261221115444_signups_drop_device_key`, on REAL PostgreSQL,
 * on the rows an upgrading database has: every sign-up keeps what the API
 * reads, the old key column and the rollout trigger go, and a sign-up
 * written the way the API writes it now goes in as before.
 *
 * The suite works on the database as it was the moment before
 * (`testing/migration-replay.ts`): every earlier migration, replayed into a
 * schema of its own. Nothing reaches the tables the other proof suites use.
 */

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = "20261221115444_signups_drop_device_key";
const SCHEMA = "signups_drop_device_key_proof";

type Tx = Prisma.TransactionClient;

const { build, drop, onOldShape, migrate } = migrationReplay<Tx>(
  db,
  PROOF_URL ?? "",
  MIGRATION,
  SCHEMA,
);

/** Two sign-ups as the API writes them now: one open, one claimed. */
const ROWS: string[] = [
  `INSERT INTO "signups"
     ("id", "claim_token_hash", "code_hash", "device_key_id", "key_token_id",
      "key_secret_hash", "computer", "organization_id", "status", "expires_at")
   VALUES ('open', 'claim-1', 'code-1', 'key-1', 'tokenid00001', 'hash-1',
           'agent', 'unclaimed', 'unclaimed', now() + interval '7 days')`,
  `INSERT INTO "signups"
     ("id", "claim_token_hash", "code_hash", "device_key_id", "key_token_id",
      "key_secret_hash", "status", "claimed_as", "claimed_vault_id",
      "expires_at")
   VALUES ('claimed', 'claim-2', 'code-2', 'key-2', 'tokenid00002', 'hash-2',
           'claimed', 'device', 'vault', now() + interval '30 days')`,
];

const fill = async (tx: Tx) => {
  for (const statement of ROWS) await tx.$executeRawUnsafe(statement);
};

const rowsOf = <T>(tx: Tx, sql: string): Promise<T[]> =>
  tx.$queryRawUnsafe<T[]>(sql);

const countOf = async (tx: Tx, sql: string): Promise<number> =>
  (await rowsOf<{ n: number }>(tx, sql))[0]?.n ?? 0;

describe.skipIf(!PROOF_URL)(
  "signups_drop_device_key migration (real PostgreSQL)",
  () => {
    beforeAll(build, 180_000);
    afterAll(drop);

    it("keeps every sign-up as the API reads it, and drops the old column and trigger", async () => {
      await onOldShape(async (tx) => {
        await fill(tx);
        await migrate(tx);

        expect(
          await rowsOf(
            tx,
            `SELECT "id", "key_token_id", "key_secret_hash", "computer",
                    "organization_id", "status", "claimed_as", "claimed_vault_id"
               FROM "signups" ORDER BY "id"`,
          ),
        ).toEqual([
          {
            id: "claimed",
            key_token_id: "tokenid00002",
            key_secret_hash: "hash-2",
            computer: "person",
            organization_id: null,
            status: "claimed",
            claimed_as: "device",
            claimed_vault_id: "vault",
          },
          {
            id: "open",
            key_token_id: "tokenid00001",
            key_secret_hash: "hash-1",
            computer: "agent",
            organization_id: "unclaimed",
            status: "unclaimed",
            claimed_as: null,
            claimed_vault_id: null,
          },
        ]);
        expect(
          await countOf(
            tx,
            `SELECT count(*)::int AS n FROM information_schema.columns
              WHERE table_schema = '${SCHEMA}' AND table_name = 'signups'
                AND column_name = 'device_key_id'`,
          ),
        ).toBe(0);
        expect(
          await countOf(
            tx,
            `SELECT count(*)::int AS n FROM pg_trigger t
               JOIN pg_class c ON c.oid = t.tgrelid
               JOIN pg_namespace s ON s.oid = c.relnamespace
              WHERE s.nspname = '${SCHEMA}'
                AND t.tgname = 'signups_fill_from_device_key'`,
          ),
        ).toBe(0);
        expect(
          await countOf(
            tx,
            `SELECT count(*)::int AS n FROM pg_proc p
               JOIN pg_namespace s ON s.oid = p.pronamespace
              WHERE s.nspname = '${SCHEMA}'
                AND p.proname = 'signups_fill_from_device_key'`,
          ),
        ).toBe(0);
      });
    });

    it("takes a sign-up as the API writes it now, and fills in nothing of its own", async () => {
      await onOldShape(async (tx) => {
        await fill(tx);
        await migrate(tx);
        await tx.$executeRawUnsafe(
          `INSERT INTO "signups"
             ("id", "claim_token_hash", "code_hash", "key_token_id",
              "key_secret_hash", "computer", "status", "expires_at")
           VALUES ('new', 'claim-3', 'code-3', 'tokenid00003', 'hash-3',
                   'person', 'unclaimed', now() + interval '7 days')`,
        );
        // The trigger made every claim a device. Gone, the row keeps what
        // was written.
        await tx.$executeRawUnsafe(
          `UPDATE "signups" SET "status" = 'claimed' WHERE "id" = 'new'`,
        );
        expect(
          await rowsOf(
            tx,
            `SELECT "key_token_id", "status", "claimed_as" FROM "signups"
              WHERE "id" = 'new'`,
          ),
        ).toEqual([
          { key_token_id: "tokenid00003", status: "claimed", claimed_as: null },
        ]);
        // Two sign-ups never share a key.
        await expect(
          tx.$executeRawUnsafe(
            `UPDATE "signups" SET "key_token_id" = 'tokenid00001'
              WHERE "id" = 'new'`,
          ),
        ).rejects.toThrow(/23505|already exists/);
      });
    });
  },
);

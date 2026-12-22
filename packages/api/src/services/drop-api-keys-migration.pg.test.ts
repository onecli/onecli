/**
 * Proof for `20261201185042_drop_api_keys`, on REAL PostgreSQL: it applies
 * to the tables an upgrading database has, with keys still in the table,
 * takes the table and nothing else, and gives up with nothing changed when
 * a table it must lock is busy.
 *
 * `prisma migrate deploy` has already applied the migration to the proof
 * database, so `api_keys` is gone there. Each case rebuilds it in a schema
 * of its own, beside copies of the three tables its foreign keys point at,
 * and runs the file that ships. Nothing of it reaches the tables the other
 * proof suites use.
 *
 * Env-gated (see `pg-proof.ts`).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Prisma } from "@onecli/db";
import { OLD_API_KEYS_TABLE } from "../testing/old-api-keys-table.js";
import { useOwnPool } from "../testing/pg-own-pool.js";
import { deferred, proofDatabaseUrl } from "../testing/pg-proof.js";

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../db/prisma/migrations/20261201185042_drop_api_keys/migration.sql",
);

/** The file's statements, comment lines dropped, one per entry. */
const SHIPPED = readFileSync(MIGRATION, "utf8")
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n")
  .split(";")
  .map((statement) => statement.trim())
  .filter((statement) => statement !== "");

/** The three tables the foreign keys of `api_keys` point at. */
const POINTED_AT = ["organizations", "users", "vaults"] as const;
/** Where every key is stored from here on. The migration must not touch it. */
const KEPT = [...POINTED_AT, "managing_keys"] as const;

/**
 * What the migration touches, as a database upgrading to this release has
 * it: `api_keys` as it was, and the other tables copied from today's
 * (columns, defaults and indexes).
 */
const UPGRADING_SHAPE: string[] = [
  ...KEPT.map(
    (table) => `CREATE TABLE "${table}" (LIKE public."${table}" INCLUDING ALL)`,
  ),
  ...OLD_API_KEYS_TABLE,
];

/**
 * One organization with a vault and a person, two keys stored as they are
 * (one of each kind) and one key stored as a hash.
 */
const ROWS: string[] = [
  `INSERT INTO "organizations" ("id", "name", "slug", "updated_at")
   VALUES ('org', 'org', 'org', now())`,
  `INSERT INTO "users" ("id", "email", "external_auth_id", "updated_at")
   VALUES ('user', 'user@example.invalid', 'user', now())`,
  `INSERT INTO "vaults" ("id", "organization_id", "updated_at")
   VALUES ('vault', 'org', now())`,
  `INSERT INTO "api_keys"
     ("id", "key", "user_id", "user_email", "scope", "workspace_id", "updated_at")
   VALUES ('plain-vault', 'not-a-real-key-1', 'user', 'user@example.invalid',
           'workspace', 'vault', now())`,
  `INSERT INTO "api_keys"
     ("id", "key", "user_id", "user_email", "scope", "organization_id", "updated_at")
   VALUES ('plain-org', 'not-a-real-key-2', 'user', 'user@example.invalid',
           'organization', 'org', now())`,
  `INSERT INTO "managing_keys"
     ("id", "organization_id", "user_id", "secret_hash", "name", "created_via",
      "legacy_workspace_id")
   VALUES ('hashed', 'org', 'user', 'not-a-real-hash', 'Older key', 'migrated',
           'vault')`,
];

type Db = typeof import("@onecli/db").db;
type Tx = Prisma.TransactionClient;

let db: Db;
let release: () => Promise<void> = async () => {};

beforeAll(async () => {
  if (!PROOF_URL) return;
  // The busy case holds two sessions at once and reads on a third.
  ({ db, release } = await useOwnPool(PROOF_URL, 4));
});

afterAll(async () => {
  await release();
});

/**
 * Everything in `schema` whose name starts `api_keys`, by kind and name.
 * A column's NOT NULL is left out: only newer PostgreSQL lists it as a
 * constraint, and it goes with the table either way.
 */
const ofApiKeys = async (
  client: Tx | Db,
  schema: string,
): Promise<string[]> => {
  const relations = await client.$queryRawUnsafe<{ name: string }[]>(
    `SELECT c.relkind::text || ' ' || c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname LIKE 'api\\_keys%'`,
    schema,
  );
  const constraints = await client.$queryRawUnsafe<{ name: string }[]>(
    `SELECT 'constraint ' || con.conname AS name
       FROM pg_constraint con JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE n.nspname = $1 AND con.conname LIKE 'api\\_keys%'
        AND con.contype <> 'n'`,
    schema,
  );
  return [...relations, ...constraints].map((row) => row.name).sort();
};

/** Before the migration: the table, its six indexes and four constraints. */
const BEFORE = [
  "constraint api_keys_organization_id_fkey",
  "constraint api_keys_pkey",
  "constraint api_keys_user_id_fkey",
  "constraint api_keys_workspace_id_fkey",
  "i api_keys_key_key",
  "i api_keys_organization_id_idx",
  "i api_keys_pkey",
  "i api_keys_scope_idx",
  "i api_keys_user_id_idx",
  "i api_keys_workspace_id_idx",
  "r api_keys",
];

const columns = (client: Tx | Db, schema: string, table: string) =>
  client.$queryRawUnsafe<{ name: string; type: string; nullable: string }[]>(
    `SELECT column_name::text AS name, data_type::text AS type,
            is_nullable::text AS nullable
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY column_name`,
    schema,
    table,
  );

const count = async (
  client: Tx | Db,
  schema: string,
  table: string,
): Promise<number> => {
  const rows = await client.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM "${schema}"."${table}"`,
  );
  return rows[0]?.n ?? -1;
};

const build = async (tx: Tx, schema: string) => {
  await tx.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schema}"`);
  for (const statement of [...UPGRADING_SHAPE, ...ROWS]) {
    await tx.$executeRawUnsafe(statement);
  }
};

const migrate = async (tx: Tx) => {
  for (const statement of SHIPPED) await tx.$executeRawUnsafe(statement);
};

describe("drop_api_keys: its statements", () => {
  it("sets the lock timeout first, then only drops the table and its foreign keys", () => {
    expect(SHIPPED).toEqual([
      "SET LOCAL lock_timeout = '5s'",
      'ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_organization_id_fkey"',
      'ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_user_id_fkey"',
      'ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_workspace_id_fkey"',
      'DROP TABLE "api_keys"',
    ]);
  });
});

describe.skipIf(!PROOF_URL)("drop_api_keys migration (real PostgreSQL)", () => {
  class RolledBack extends Error {}

  it("applies with keys still in the table, and takes the table and nothing else", async () => {
    const schema = "drop_api_keys_proof";
    try {
      await db.$transaction(
        async (tx) => {
          await build(tx, schema);
          // Control: the shape before is the one the migration expects,
          // and the keys are there.
          expect(await ofApiKeys(tx, schema)).toEqual(BEFORE);
          expect(await count(tx, schema, "api_keys")).toBe(2);

          await migrate(tx);

          // The table went, with its indexes and constraints and its rows.
          expect(await ofApiKeys(tx, schema)).toEqual([]);
          // What its foreign keys pointed at, and the table every key is
          // stored in from here on, have today's columns and their rows.
          for (const table of KEPT) {
            const kept = await columns(tx, schema, table);
            expect(kept.length, table).toBeGreaterThan(2);
            expect(kept, table).toEqual(await columns(tx, "public", table));
            expect(await count(tx, schema, table), table).toBe(1);
          }
          const hashed = await tx.$queryRawUnsafe<
            { id: string; hash: string; vault: string | null }[]
          >(
            `SELECT "id", "secret_hash" AS hash, "legacy_workspace_id" AS vault
               FROM "managing_keys"`,
          );
          expect(hashed).toEqual([
            { id: "hashed", hash: "not-a-real-hash", vault: "vault" },
          ]);
          throw new RolledBack();
        },
        { timeout: 60_000, maxWait: 20_000 },
      );
    } catch (error) {
      if (!(error instanceof RolledBack)) throw error;
    }
  });

  it(
    "gives up, changing nothing, while another session reads a table it must lock",
    { timeout: 60_000 },
    async () => {
      // Committed this time: the other session has to see the tables.
      const schema = "drop_api_keys_busy_proof";
      await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      try {
        await db.$transaction((tx) => build(tx, schema), {
          timeout: 60_000,
          maxWait: 20_000,
        });

        // A request in flight: it has read `vaults` and not finished.
        const reading = deferred();
        const read = deferred();
        const reader = db.$transaction(
          async (tx) => {
            await tx.$queryRawUnsafe(
              `SELECT count(*)::int AS n FROM "${schema}"."vaults"`,
            );
            read.release();
            await reading.promise;
          },
          { timeout: 60_000, maxWait: 20_000 },
        );
        await read.promise;

        const started = Date.now();
        try {
          await expect(
            db.$transaction(
              async (tx) => {
                await tx.$executeRawUnsafe(
                  `SET LOCAL search_path TO "${schema}"`,
                );
                await migrate(tx);
              },
              { timeout: 60_000, maxWait: 20_000 },
            ),
          ).rejects.toThrow(/lock timeout/);
        } finally {
          reading.release();
          await reader;
        }
        // It waited the migration's own five seconds, then stopped.
        expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);

        // Nothing changed: the two foreign keys it had already dropped in
        // that transaction are back, and every key is still there.
        expect(await ofApiKeys(db, schema)).toEqual(BEFORE);
        expect(await count(db, schema, "api_keys")).toBe(2);
        expect(await count(db, schema, "managing_keys")).toBe(1);
      } finally {
        await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
    },
  );
});

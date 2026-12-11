/**
 * Proof for `20261202115614_drop_old_agent_token`, on REAL PostgreSQL: it
 * applies to `agents` as an upgrading database has it, with old tokens and
 * an old default flag still in it, takes the two columns and the token's
 * index and nothing else, keeps every agent, and gives up with nothing
 * changed when the table is busy.
 *
 * `prisma migrate deploy` has already applied the migration to the proof
 * database, so the columns are gone there, and a later migration has taken
 * the table itself. Each case builds `agents` again in a schema of its own,
 * as it stood the moment before this migration, and runs the file that ships. Nothing of it reaches the tables the other
 * proof suites use.
 *
 * Env-gated (see `pg-proof.ts`).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Prisma } from "@onecli/db";
import { useOwnPool } from "../testing/pg-own-pool.js";
import { deferred, proofDatabaseUrl } from "../testing/pg-proof.js";

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../db/prisma/migrations/20261202115614_drop_old_agent_token/migration.sql",
);

/** The file's statements, comment lines dropped, one per entry. */
const SHIPPED = readFileSync(MIGRATION, "utf8")
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n")
  .split(";")
  .map((statement) => statement.trim())
  .filter((statement) => statement !== "");

/**
 * `agents` as a database upgrading to this release has it: the columns,
 * defaults and indexes the earlier migrations left, read from a replay of
 * them. Its key to `vaults` is left out, as the cases have no vault.
 */
const UPGRADING_SHAPE: string[] = [
  `CREATE TABLE "agents" (
     "id" TEXT NOT NULL,
     "name" TEXT NOT NULL,
     "access_token" TEXT,
     "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updated_at" TIMESTAMP(3) NOT NULL,
     "is_default" BOOLEAN,
     "identifier" TEXT NOT NULL,
     "vault_id" TEXT NOT NULL,
     "image_data" BYTEA,
     "image_mime" TEXT,
     "image_key" TEXT,
     "runtime" TEXT,
     "provider" TEXT,
     "kind" TEXT,
     CONSTRAINT "agents_pkey" PRIMARY KEY ("id")
   )`,
  `CREATE UNIQUE INDEX "agents_access_token_key" ON "agents"("access_token")`,
  `CREATE UNIQUE INDEX "agents_vault_id_identifier_key"
     ON "agents"("vault_id", "identifier")`,
  `CREATE INDEX "agents_vault_id_idx" ON "agents"("vault_id")`,
];

/** The table's columns once the migration has run: the two are gone. */
const AFTER_COLUMNS = [
  "created_at",
  "id",
  "identifier",
  "image_data",
  "image_key",
  "image_mime",
  "kind",
  "name",
  "provider",
  "runtime",
  "updated_at",
  "vault_id",
];

/** An agent from before 3.0 with its token and the old default flag, and
 * one made since with neither. */
const ROWS: string[] = [
  `INSERT INTO "agents"
     ("id", "vault_id", "name", "identifier", "access_token", "is_default",
      "updated_at")
   VALUES ('old', 'vault', 'old', 'old', 'not-a-real-token', true, now())`,
  `INSERT INTO "agents" ("id", "vault_id", "name", "identifier", "updated_at")
   VALUES ('new', 'vault', 'new', 'new', now())`,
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

const columns = (client: Tx | Db, schema: string) =>
  client.$queryRawUnsafe<{ name: string; type: string; nullable: string }[]>(
    `SELECT column_name::text AS name, data_type::text AS type,
            is_nullable::text AS nullable
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'agents'
      ORDER BY column_name`,
    schema,
  );

const indexes = async (client: Tx | Db, schema: string): Promise<string[]> =>
  (
    await client.$queryRawUnsafe<{ name: string }[]>(
      `SELECT indexname::text AS name FROM pg_indexes
        WHERE schemaname = $1 AND tablename = 'agents'
        ORDER BY indexname`,
      schema,
    )
  ).map((row) => row.name);

const agentIds = async (client: Tx | Db, schema: string): Promise<string[]> =>
  (
    await client.$queryRawUnsafe<{ id: string }[]>(
      `SELECT "id" FROM "${schema}"."agents" ORDER BY "id"`,
    )
  ).map((row) => row.id);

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

describe("drop_old_agent_token: its statements", () => {
  it("sets the lock timeout first, then only drops the index and the two columns", () => {
    expect(SHIPPED).toEqual([
      "SET LOCAL lock_timeout = '5s'",
      'DROP INDEX "agents_access_token_key"',
      'ALTER TABLE "agents" DROP COLUMN "access_token",\nDROP COLUMN "is_default"',
    ]);
  });
});

describe.skipIf(!PROOF_URL)(
  "drop_old_agent_token migration (real PostgreSQL)",
  () => {
    class RolledBack extends Error {}

    it("applies with old tokens in the table, takes the two columns and keeps every agent", async () => {
      const schema = "drop_old_agent_token_proof";
      try {
        await db.$transaction(
          async (tx) => {
            await build(tx, schema);
            const before = await columns(tx, schema);
            // Control: the two columns and the index are there to drop.
            expect(before.map((c) => c.name)).toEqual(
              expect.arrayContaining(["access_token", "is_default"]),
            );
            expect(await indexes(tx, schema)).toContain(
              "agents_access_token_key",
            );

            await migrate(tx);

            // The rest of the table exactly: nothing else went, nothing
            // changed.
            expect((await columns(tx, schema)).map((c) => c.name)).toEqual(
              AFTER_COLUMNS,
            );
            expect(await columns(tx, schema)).toEqual(
              before.filter(
                (c) => c.name !== "access_token" && c.name !== "is_default",
              ),
            );
            expect(await indexes(tx, schema)).toEqual([
              "agents_pkey",
              "agents_vault_id_identifier_key",
              "agents_vault_id_idx",
            ]);
            expect(await agentIds(tx, schema)).toEqual(["new", "old"]);
            throw new RolledBack();
          },
          { timeout: 60_000, maxWait: 20_000 },
        );
      } catch (error) {
        if (!(error instanceof RolledBack)) throw error;
      }
    });

    it(
      "gives up, changing nothing, while another session reads the table",
      { timeout: 60_000 },
      async () => {
        // Committed this time: the other session has to see the table.
        const schema = "drop_old_agent_token_busy_proof";
        await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        try {
          await db.$transaction((tx) => build(tx, schema), {
            timeout: 60_000,
            maxWait: 20_000,
          });
          const before = {
            columns: await columns(db, schema),
            indexes: await indexes(db, schema),
          };

          // A request in flight, as the gateway's: it has read `agents` and
          // not finished.
          const reading = deferred();
          const read = deferred();
          const reader = db.$transaction(
            async (tx) => {
              await tx.$queryRawUnsafe(
                `SELECT count(*)::int AS n FROM "${schema}"."agents"`,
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

          // Nothing changed: the columns, the index and every agent.
          expect(await columns(db, schema)).toEqual(before.columns);
          expect(await indexes(db, schema)).toEqual(before.indexes);
          expect(await agentIds(db, schema)).toEqual(["new", "old"]);
        } finally {
          await db.$executeRawUnsafe(
            `DROP SCHEMA IF EXISTS "${schema}" CASCADE`,
          );
        }
      },
    );
  },
);

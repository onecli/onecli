/**
 * Proof for `20261125021906_add_request_log_items_index`: the GIN index on
 * request_logs.item_ids is built CONCURRENTLY (no write lock on a live
 * table). `prisma migrate deploy` has already applied it to the proof
 * database, and `20261207194257_services_agent_sessions` after it, which
 * renames the column to service_ids and the index with it. So the index is
 * read under its name of today, and the file under the name it wrote. A
 * failed concurrent build leaves an INVALID index behind that
 * `IF NOT EXISTS` would accept, so the check is `indisvalid`, not existence.
 * The file can no longer run on today's table, which has no item_ids. The
 * retry case runs it twice on the table as it was, in a schema of its own.
 * The file must stay one statement: Prisma only skips the wrapping
 * transaction for a single-statement migration.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useOwnPool } from "../testing/pg-own-pool.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../db/prisma/migrations/20261125021906_add_request_log_items_index/migration.sql",
);

type DbModule = typeof import("@onecli/db");
let db: DbModule["db"];
let release: () => Promise<void> = async () => {};

/** Where the retry case builds the table as it was. */
const OLD_SCHEMA = "request_log_items_index_proof";

beforeAll(async () => {
  if (!PROOF_URL) return;
  // One connection: the retry case sets its search path on the session, and
  // a concurrent build cannot run inside a transaction that would carry it.
  ({ db, release } = await useOwnPool(PROOF_URL, 1));
});

afterAll(async () => {
  await release();
});

describe.skipIf(!PROOF_URL)("add_request_log_items_index migration", () => {
  it("leaves a valid, ready GIN index, today on service_ids", async () => {
    const rows = await db.$queryRaw<
      { valid: boolean; ready: boolean; method: string; column: string }[]
    >`
      SELECT i.indisvalid AS valid, i.indisready AS ready, am.amname AS method,
             a.attname AS column
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_am am ON am.oid = c.relam
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE c.relname = 'request_logs_service_ids_idx'
        AND i.indrelid = 'request_logs'::regclass`;
    expect(rows).toEqual([
      { valid: true, ready: true, method: "gin", column: "service_ids" },
    ]);
  });

  it("is one concurrent statement, so Prisma runs it outside a transaction", () => {
    const statements = readFileSync(MIGRATION, "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((statement) => statement.trim())
      .filter((statement) => statement !== "");
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(
      /^CREATE INDEX CONCURRENTLY IF NOT EXISTS "request_logs_item_ids_idx"/,
    );
  });

  it("re-applies as a no-op (deploy retries)", async () => {
    const sql = readFileSync(MIGRATION, "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .trim();
    await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${OLD_SCHEMA}" CASCADE`);
    try {
      await db.$executeRawUnsafe(`CREATE SCHEMA "${OLD_SCHEMA}"`);
      await db.$executeRawUnsafe(
        `CREATE TABLE "${OLD_SCHEMA}"."request_logs"
           ("id" TEXT PRIMARY KEY, "item_ids" TEXT[])`,
      );
      await db.$executeRawUnsafe(`SET search_path TO "${OLD_SCHEMA}"`);

      // The deploy, then the retry: the same file, twice.
      await expect(db.$executeRawUnsafe(sql)).resolves.toBe(0);
      await expect(db.$executeRawUnsafe(sql)).resolves.toBe(0);

      // Control: the file did build its index there, once, and it is whole.
      const built = await db.$queryRawUnsafe<
        { valid: boolean; method: string; column: string }[]
      >(
        `SELECT i.indisvalid AS valid, am.amname::text AS method,
                a.attname::text AS column
           FROM pg_index i
           JOIN pg_class c ON c.oid = i.indexrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_am am ON am.oid = c.relam
           JOIN pg_attribute a
             ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
          WHERE n.nspname = $1 AND c.relname = 'request_logs_item_ids_idx'`,
        OLD_SCHEMA,
      );
      expect(built).toEqual([
        { valid: true, method: "gin", column: "item_ids" },
      ]);
    } finally {
      await db.$executeRawUnsafe(`RESET search_path`);
      await db.$executeRawUnsafe(
        `DROP SCHEMA IF EXISTS "${OLD_SCHEMA}" CASCADE`,
      );
    }
  });
});

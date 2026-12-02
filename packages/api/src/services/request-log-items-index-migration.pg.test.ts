/**
 * Proof for `20261125021906_add_request_log_items_index`: the GIN index on
 * request_logs.item_ids is built CONCURRENTLY (no write lock on a live
 * table). `prisma migrate deploy` has already applied it to the proof
 * database. A failed concurrent build leaves an INVALID index behind that
 * `IF NOT EXISTS` would accept, so the check is `indisvalid`, not existence.
 * The file must stay one statement: Prisma only skips the wrapping
 * transaction for a single-statement migration.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../db/prisma/migrations/20261125021906_add_request_log_items_index/migration.sql",
);

type DbModule = typeof import("@onecli/db");
let db: DbModule["db"];

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  ({ db } = await import("@onecli/db"));
});

describe.skipIf(!PROOF_URL)("add_request_log_items_index migration", () => {
  it("leaves a valid, ready GIN index on item_ids", async () => {
    const rows = await db.$queryRaw<
      { valid: boolean; ready: boolean; method: string; column: string }[]
    >`
      SELECT i.indisvalid AS valid, i.indisready AS ready, am.amname AS method,
             a.attname AS column
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_am am ON am.oid = c.relam
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE c.relname = 'request_logs_item_ids_idx'
        AND i.indrelid = 'request_logs'::regclass`;
    expect(rows).toEqual([
      { valid: true, ready: true, method: "gin", column: "item_ids" },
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
    await expect(db.$executeRawUnsafe(sql)).resolves.toBe(0);
  });
});

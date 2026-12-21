/**
 * Proof for `20261214154004_index_request_logs_agent_session`, on REAL
 * PostgreSQL with every migration applied: one session's rows of the
 * request log have an index of their own, session first, then time. A list
 * of agent sessions counts each one's requests through it, and a
 * session's Activity tab pages its newest rows through it. The index is
 * built CONCURRENTLY (no write lock on a live table), so the file must
 * stay one statement: Prisma only skips the wrapping transaction for a
 * single-statement migration. A failed concurrent build leaves an INVALID
 * index that `IF NOT EXISTS` would accept, so the check is `indisvalid`,
 * not existence.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationStatements } from "../testing/migration-statements.js";
import { useOwnPool } from "../testing/pg-own-pool.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../db/prisma/migrations/20261214154004_index_request_logs_agent_session/migration.sql",
);

const INDEX = "request_logs_agent_session_id_created_at_idx";

type DbModule = typeof import("@onecli/db");
let db: DbModule["db"];
let release: () => Promise<void> = async () => {};

beforeAll(async () => {
  if (!PROOF_URL) return;
  // One connection, outside any transaction: a concurrent build cannot run
  // in one.
  ({ db, release } = await useOwnPool(PROOF_URL, 1));
});

afterAll(async () => {
  await release();
});

describe.skipIf(!PROOF_URL)(
  "index_request_logs_agent_session migration",
  () => {
    it("leaves a valid, ready index on the session, then the time", async () => {
      const rows = await db.$queryRaw<
        { valid: boolean; ready: boolean; columns: string[] }[]
      >`
      SELECT i.indisvalid AS valid, i.indisready AS ready,
             ARRAY(
               SELECT a.attname::text
                 FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, n)
                 JOIN pg_attribute a
                   ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                ORDER BY k.n
             ) AS columns
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relname = ${INDEX}
         AND i.indrelid = 'request_logs'::regclass`;
      expect(rows).toEqual([
        {
          valid: true,
          ready: true,
          columns: ["agent_session_id", "created_at"],
        },
      ]);
    });

    it("is one concurrent statement, so Prisma runs it outside a transaction", () => {
      const statements = migrationStatements(readFileSync(MIGRATION, "utf8"));
      expect(statements).toHaveLength(1);
      expect(statements[0]).toMatch(
        new RegExp(`^CREATE INDEX CONCURRENTLY IF NOT EXISTS "${INDEX}"`),
      );
    });

    it("runs again as a no-op (a deploy that retries)", async () => {
      const [statement] = migrationStatements(readFileSync(MIGRATION, "utf8"));
      await expect(db.$executeRawUnsafe(statement ?? "")).resolves.toBe(0);
    });
  },
);

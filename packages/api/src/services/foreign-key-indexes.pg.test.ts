/**
 * Every foreign key has an index that starts with its column (its first
 * column, for a key of two), on REAL PostgreSQL, with every migration
 * applied.
 *
 * Without one, each delete of the parent row reads the whole child table
 * to find the rows that point at it (to refuse, cascade or clear them).
 * Deleting a person fires about fifteen such checks. PostgreSQL makes the
 * index on the parent side of a key, never on the child side, so a new
 * foreign key needs its index written beside it. A partial index does not
 * count: it does not serve the check for every row. This test names the
 * key that has none.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationStatements } from "../testing/migration-statements.js";
import { useOwnPool } from "../testing/pg-own-pool.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

const PROOF_URL = proofDatabaseUrl();

type DbModule = typeof import("@onecli/db");
let db: DbModule["db"];
let release: () => Promise<void> = async () => {};

beforeAll(async () => {
  if (!PROOF_URL) return;
  ({ db, release } = await useOwnPool(PROOF_URL, 1));
});

afterAll(async () => {
  await release();
});

describe.skipIf(!PROOF_URL)("foreign key indexes", () => {
  it("leaves no foreign key without an index that starts with its column", async () => {
    const unindexed = await db.$queryRaw<{ key: string }[]>`
      SELECT c.conrelid::regclass::text || '.' || c.conname AS key
        FROM pg_constraint c
       WHERE c.contype = 'f'
         AND c.connamespace = 'public'::regnamespace
         AND NOT EXISTS (
               SELECT 1 FROM pg_index i
                WHERE i.indrelid = c.conrelid
                  AND i.indisvalid
                  AND i.indpred IS NULL
                  AND i.indkey[0] = c.conkey[1])
       ORDER BY 1`;

    expect(unindexed).toEqual([]);
  });

  // A concurrent build cannot run in a transaction: Prisma only skips the
  // wrapping one for a file of one statement.
  it("builds the audit_logs index concurrently, in a file of one statement", () => {
    const statements = migrationStatements(
      readFileSync(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "../../../db/prisma/migrations/20261211183218_index_audit_logs_user_id/migration.sql",
        ),
        "utf8",
      ),
    );
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(
      /^CREATE INDEX CONCURRENTLY IF NOT EXISTS "audit_logs_user_id_idx"/,
    );
  });
});

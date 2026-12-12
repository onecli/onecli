/**
 * Proof for `BACKFILL`: every audit row of a vault gets the vault's
 * organization, on REAL PostgreSQL.
 *
 * The file commits once per vault, so it cannot run inside the rolled-back
 * transaction of `testing/migration-replay.ts`. It runs here on its own
 * connection, on two tables of its own schema that hold the columns it
 * reads, twice: the deploy and a retry. It must stay one statement: Prisma
 * only skips the wrapping transaction for a file of one statement.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationStatements } from "../testing/migration-statements.js";
import { useOwnPool } from "../testing/pg-own-pool.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

const PROOF_URL = proofDatabaseUrl();

const BACKFILL = "20261211183221_backfill_audit_organization";
const SQL = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    `../../../db/prisma/migrations/${BACKFILL}/migration.sql`,
  ),
  "utf8",
);

type DbModule = typeof import("@onecli/db");
let db: DbModule["db"];
let release: () => Promise<void> = async () => {};

const SCHEMA = "backfill_audit_organization_proof";

beforeAll(async () => {
  if (!PROOF_URL) return;
  // One connection: the search path is set on the session, and the block's
  // COMMITs need a session with no transaction open.
  ({ db, release } = await useOwnPool(PROOF_URL, 1));
});

afterAll(async () => {
  await release();
});

describe.skipIf(!PROOF_URL)("backfill_audit_organization migration", () => {
  it("is one statement, so Prisma runs it outside a transaction", () => {
    expect(migrationStatements(SQL)).toHaveLength(1);
  });

  it("gives a vault's rows its organization in batches, leaves every other row, and runs again as a no-op", async () => {
    const [statement] = migrationStatements(SQL);
    await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    try {
      await db.$executeRawUnsafe(`CREATE SCHEMA "${SCHEMA}"`);
      await db.$executeRawUnsafe(`SET search_path TO "${SCHEMA}"`);
      await db.$executeRawUnsafe(
        `CREATE TABLE "vaults" ("id" TEXT PRIMARY KEY, "organization_id" TEXT NOT NULL)`,
      );
      await db.$executeRawUnsafe(
        `CREATE TABLE "audit_logs"
           ("id" TEXT PRIMARY KEY, "vault_id" TEXT, "organization_id" TEXT,
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT now())`,
      );
      await db.$executeRawUnsafe(
        `INSERT INTO "vaults" VALUES ('v_a', 'org_a'), ('v_b', 'org_b')`,
      );
      await db.$executeRawUnsafe(
        `INSERT INTO "audit_logs" ("id", "vault_id", "organization_id") VALUES
           ('a_vault_only', 'v_a', NULL),
           ('b_vault_only', 'v_b', NULL),
           ('c_both', 'v_a', 'org_a'),
           ('d_org_only', NULL, 'org_b'),
           ('e_account', NULL, NULL)`,
      );
      // More than one batch of one vault: 6000 rows at one moment (a batch
      // ends inside them) and 6000 more, each a moment later.
      await db.$executeRawUnsafe(
        `INSERT INTO "audit_logs" ("id", "vault_id", "organization_id", "created_at")
           SELECT 'f_' || i, 'v_a', NULL,
                  TIMESTAMP '2026-12-01 00:00:00'
                    + (GREATEST(i - 6000, 0) || ' milliseconds')::interval
             FROM generate_series(1, 12000) i`,
      );

      const rows = () =>
        db.$queryRawUnsafe<{ id: string; organization_id: string | null }[]>(
          `SELECT "id", "organization_id" FROM "audit_logs"
            WHERE "id" NOT LIKE 'f%' ORDER BY "id"`,
        );
      const bulk = () =>
        db.$queryRawUnsafe<{ organization_id: string | null; rows: number }[]>(
          `SELECT "organization_id", count(*)::int AS "rows" FROM "audit_logs"
            WHERE "id" LIKE 'f%' GROUP BY 1`,
        );
      const expected = [
        { id: "a_vault_only", organization_id: "org_a" },
        { id: "b_vault_only", organization_id: "org_b" },
        { id: "c_both", organization_id: "org_a" },
        { id: "d_org_only", organization_id: "org_b" },
        { id: "e_account", organization_id: null },
      ];

      await db.$executeRawUnsafe(statement ?? "");
      expect(await rows()).toEqual(expected);
      expect(await bulk()).toEqual([{ organization_id: "org_a", rows: 12000 }]);

      await db.$executeRawUnsafe(statement ?? "");
      expect(await rows()).toEqual(expected);
      expect(await bulk()).toEqual([{ organization_id: "org_a", rows: 12000 }]);
    } finally {
      await db.$executeRawUnsafe(`RESET search_path`);
      await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    }
  });
});

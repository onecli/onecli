import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// `@onecli/db` connects where DATABASE_URL points when it loads, so the pin
// is hoisted.
vi.hoisted(() => {
  const proofUrl = process.env.POLICY_PROOF_DATABASE_URL;
  if (proofUrl) process.env.DATABASE_URL = proofUrl;
});

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { db, type Prisma } from "@onecli/db";
import { migrationReplay } from "../testing/migration-replay.js";
import { migrationStatements } from "../testing/migration-statements.js";
import { deferred, proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * Proof for `20261215132058_drop_demo_sandboxes`, on REAL PostgreSQL: it
 * applies to the tables an upgrading database has, with a demo sandbox
 * still in the table, takes the table and nothing else (the agent session
 * it named stays), and gives up with nothing changed when a table it must
 * lock is busy.
 *
 * The suite works on the database as it was the moment before
 * (`testing/migration-replay.ts`): every earlier migration, replayed into a
 * schema of its own. Nothing reaches the tables the other proof suites use.
 */

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = "20261215132058_drop_demo_sandboxes";
const SCHEMA = "drop_demo_sandboxes_proof";

type Tx = Prisma.TransactionClient;

const { build, drop, onOldShape, migrate } = migrationReplay<Tx>(
  db,
  PROOF_URL ?? "",
  MIGRATION,
  SCHEMA,
);

/** The file's statements, as `migrate` runs them. */
const SHIPPED = migrationStatements(
  readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      `../../../db/prisma/migrations/${MIGRATION}/migration.sql`,
    ),
    "utf8",
  ),
);

/**
 * One person in an organization with a vault, a live agent session on it,
 * and the demo sandbox that runs as that session.
 */
const ROWS: string[] = [
  `INSERT INTO "users" ("id", "email", "external_auth_id", "updated_at")
   VALUES ('user', 'dana@example.com', 'user', now())`,
  `INSERT INTO "organizations" ("id", "name", "slug", "updated_at")
   VALUES ('org', 'org', 'org', now())`,
  `INSERT INTO "vaults" ("id", "organization_id", "updated_at")
   VALUES ('vault', 'org', now())`,
  `INSERT INTO "agent_sessions"
     ("id", "organization_id", "vault_id", "name", "token_id", "secret_hash", "started_via")
   VALUES ('session', 'org', 'vault', 'demo-sandbox', 'tokenid00001', 'not-a-real-hash', 'dashboard')`,
  `INSERT INTO "demo_sandboxes"
     ("id", "organization_id", "user_id", "vault_id", "boat_sandbox_id",
      "agent_session_id", "agent_session_name", "state", "ends_at", "updated_at")
   VALUES ('box', 'org', 'user', 'vault', 'boat-box', 'session', 'demo-sandbox',
           'connected', now() + interval '1 hour', now())`,
];

const fill = async (tx: Tx) => {
  for (const statement of ROWS) await tx.$executeRawUnsafe(statement);
};

/**
 * In the replay's schema, everything named for the demo sandboxes:
 * relations by kind and name, and constraints. A column's NOT NULL is left
 * out: only newer PostgreSQL lists it as a constraint.
 */
const ofDemoSandboxes = async (tx: Tx | typeof db): Promise<string[]> => {
  const relations = await tx.$queryRawUnsafe<{ name: string }[]>(
    `SELECT c.relkind::text || ' ' || c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname LIKE 'demo\\_sandboxes%'`,
    SCHEMA,
  );
  const constraints = await tx.$queryRawUnsafe<{ name: string }[]>(
    `SELECT 'constraint ' || con.conname AS name
       FROM pg_constraint con JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE n.nspname = $1 AND con.conname LIKE 'demo\\_sandboxes%'
        AND con.contype <> 'n'`,
    SCHEMA,
  );
  return [...relations, ...constraints].map((row) => row.name).sort();
};

/** Before the migration: the table, its indexes and its keys. */
const BEFORE = [
  "constraint demo_sandboxes_agent_session_id_fkey",
  "constraint demo_sandboxes_pkey",
  "constraint demo_sandboxes_user_id_fkey",
  "constraint demo_sandboxes_vault_in_org_fkey",
  "i demo_sandboxes_agent_session_id_idx",
  "i demo_sandboxes_boat_sandbox_id_key",
  "i demo_sandboxes_organization_id_user_id_idx",
  "i demo_sandboxes_pkey",
  "i demo_sandboxes_state_ends_at_idx",
  "i demo_sandboxes_user_id_idx",
  "i demo_sandboxes_vault_id_organization_id_idx",
  "r demo_sandboxes",
];

/** The rows the migration must leave: every table but the one it takes. */
const KEPT = ["users", "organizations", "vaults", "agent_sessions"] as const;

const count = async (tx: Tx | typeof db, table: string): Promise<number> => {
  const rows = await tx.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM "${SCHEMA}"."${table}"`,
  );
  return rows[0]?.n ?? -1;
};

describe("drop_demo_sandboxes: its statements", () => {
  it("sets the lock timeout first, then only drops the table and its keys", () => {
    expect(SHIPPED).toEqual([
      "SET LOCAL lock_timeout = '5s'",
      'ALTER TABLE "demo_sandboxes" DROP CONSTRAINT "demo_sandboxes_agent_session_id_fkey"',
      'ALTER TABLE "demo_sandboxes" DROP CONSTRAINT "demo_sandboxes_user_id_fkey"',
      'ALTER TABLE "demo_sandboxes" DROP CONSTRAINT "demo_sandboxes_vault_in_org_fkey"',
      'DROP TABLE "demo_sandboxes"',
    ]);
  });
});

describe.skipIf(!PROOF_URL)(
  "drop_demo_sandboxes migration (real PostgreSQL)",
  () => {
    beforeAll(build, 180_000);
    afterAll(drop);

    it("applies with a demo sandbox still in the table, and takes the table and nothing else", async () => {
      await onOldShape(async (tx) => {
        await fill(tx);
        // Control: the shape before is the one the migration expects.
        expect(await ofDemoSandboxes(tx)).toEqual(BEFORE);
        expect(await count(tx, "demo_sandboxes")).toBe(1);

        await migrate(tx);

        // The table went, with its indexes, keys and rows.
        expect(await ofDemoSandboxes(tx)).toEqual([]);
        // Everything else is still there, the box's agent session too.
        for (const table of KEPT) {
          expect(await count(tx, table), table).toBe(1);
        }
      });
    });

    it(
      "gives up, changing nothing, while another session reads a table it must lock",
      { timeout: 60_000 },
      async () => {
        // An agent session's call in flight: it has read `agent_sessions`
        // and not finished.
        const reading = deferred();
        const read = deferred();
        const reader = db.$transaction(
          async (tx) => {
            await tx.$queryRawUnsafe(
              `SELECT count(*)::int AS n FROM "${SCHEMA}"."agent_sessions"`,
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
                  `SET LOCAL search_path TO "${SCHEMA}"`,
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

        // Nothing changed: what it had dropped in that transaction is back.
        await onOldShape(async (tx) => {
          expect(await ofDemoSandboxes(tx)).toEqual(BEFORE);
        });
      },
    );
  },
);

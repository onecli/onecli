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
 * Proof for `20261210183914_remove_access_requests`, on REAL PostgreSQL: it
 * applies to the tables an upgrading database has, with requests still in
 * the table, takes the table and the session key only it used and nothing
 * else, and gives up with nothing changed when a table it must lock is
 * busy.
 *
 * The suite works on the database as it was the moment before
 * (`testing/migration-replay.ts`): every earlier migration, replayed into a
 * schema of its own. Nothing reaches the tables the other proof suites use.
 */

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = "20261210183914_remove_access_requests";
const SCHEMA = "remove_access_requests_proof";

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
 * One organization with a vault, a key and an app, a live agent session
 * that may use the key, and two of its requests: one waiting, one allowed.
 */
const ROWS: string[] = [
  `INSERT INTO "organizations" ("id", "name", "slug", "updated_at")
   VALUES ('org', 'org', 'org', now())`,
  `INSERT INTO "vaults" ("id", "organization_id", "updated_at")
   VALUES ('vault', 'org', now())`,
  `INSERT INTO "secrets"
     ("id", "vault_id", "name", "type", "encrypted_value", "host_pattern", "updated_at")
   VALUES ('key', 'vault', 'key', 'generic', 'sealed', 'api.example.com', now())`,
  `INSERT INTO "app_connections" ("id", "vault_id", "provider", "updated_at")
   VALUES ('app', 'vault', 'github', now())`,
  `INSERT INTO "agent_sessions"
     ("id", "organization_id", "vault_id", "name", "token_id", "secret_hash", "started_via")
   VALUES ('session', 'org', 'vault', 'session', 'tokenid00001', 'not-a-real-hash', 'dashboard')`,
  `INSERT INTO "agent_session_access" ("id", "organization_id", "session_id", "secret_id")
   VALUES ('access', 'org', 'session', 'key')`,
  `INSERT INTO "access_requests"
     ("id", "organization_id", "vault_id", "session_id", "kind", "app_connection_id", "expires_at")
   VALUES ('waiting', 'org', 'vault', 'session', 'service', 'app', now() + interval '1 day')`,
  `INSERT INTO "access_requests"
     ("id", "organization_id", "vault_id", "session_id", "kind", "more_seconds", "status", "expires_at")
   VALUES ('allowed', 'org', 'vault', 'session', 'time', 3600, 'allowed', now())`,
];

const fill = async (tx: Tx) => {
  for (const statement of ROWS) await tx.$executeRawUnsafe(statement);
};

/**
 * In the replay's schema, everything named for the requests or the session
 * key they used: relations by kind and name, and constraints. A column's
 * NOT NULL is left out: only newer PostgreSQL lists it as a constraint.
 */
const ofRequests = async (tx: Tx | typeof db): Promise<string[]> => {
  const relations = await tx.$queryRawUnsafe<{ name: string }[]>(
    `SELECT c.relkind::text || ' ' || c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1
        AND (c.relname LIKE 'access\\_requests%'
             OR c.relname = 'agent_sessions_id_organization_id_vault_id_key')`,
    SCHEMA,
  );
  const constraints = await tx.$queryRawUnsafe<{ name: string }[]>(
    `SELECT 'constraint ' || con.conname AS name
       FROM pg_constraint con JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE n.nspname = $1 AND con.conname LIKE 'access\\_requests%'
        AND con.contype <> 'n'`,
    SCHEMA,
  );
  return [...relations, ...constraints].map((row) => row.name).sort();
};

/** Before the migration: the table, its indexes, its keys and its checks. */
const BEFORE = [
  "constraint access_requests_app_connection_id_fkey",
  "constraint access_requests_kind_check",
  "constraint access_requests_one_service_check",
  "constraint access_requests_pkey",
  "constraint access_requests_secret_id_fkey",
  "constraint access_requests_session_on_vault_fkey",
  "constraint access_requests_status_check",
  "constraint access_requests_time_check",
  "constraint access_requests_time_names_no_service_check",
  "i access_requests_expires_at_idx",
  "i access_requests_organization_id_vault_id_status_idx",
  "i access_requests_pkey",
  "i access_requests_session_id_idx",
  "i agent_sessions_id_organization_id_vault_id_key",
  "r access_requests",
];

/** The rows the migration must leave: every table but the one it takes. */
const KEPT = [
  "organizations",
  "vaults",
  "secrets",
  "app_connections",
  "agent_sessions",
  "agent_session_access",
] as const;

const count = async (tx: Tx | typeof db, table: string): Promise<number> => {
  const rows = await tx.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM "${SCHEMA}"."${table}"`,
  );
  return rows[0]?.n ?? -1;
};

describe("remove_access_requests: its statements", () => {
  it("sets the lock timeout first, then only drops the table, its keys and the session key it used", () => {
    expect(SHIPPED).toEqual([
      "SET LOCAL lock_timeout = '5s'",
      'ALTER TABLE "access_requests" DROP CONSTRAINT "access_requests_app_connection_id_fkey"',
      'ALTER TABLE "access_requests" DROP CONSTRAINT "access_requests_secret_id_fkey"',
      'ALTER TABLE "access_requests" DROP CONSTRAINT "access_requests_session_on_vault_fkey"',
      'DROP INDEX "agent_sessions_id_organization_id_vault_id_key"',
      'DROP TABLE "access_requests"',
    ]);
  });
});

describe.skipIf(!PROOF_URL)(
  "remove_access_requests migration (real PostgreSQL)",
  () => {
    beforeAll(build, 180_000);
    afterAll(drop);

    it("applies with requests still in the table, and takes the table and nothing else", async () => {
      await onOldShape(async (tx) => {
        await fill(tx);
        // Control: the shape before is the one the migration expects.
        expect(await ofRequests(tx)).toEqual(BEFORE);
        expect(await count(tx, "access_requests")).toBe(2);

        await migrate(tx);

        // The table went, with its indexes, keys and rows, and so did the
        // session key only its foreign key used.
        expect(await ofRequests(tx)).toEqual([]);
        // Everything else is still there, rows and all.
        for (const table of KEPT) {
          expect(await count(tx, table), table).toBe(1);
        }
        // A session's other keys stay: its access rows still point at it.
        const keys = await tx.$queryRawUnsafe<{ name: string }[]>(
          `SELECT c.relname AS name
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1
              AND c.relname = 'agent_sessions_id_organization_id_key'`,
          SCHEMA,
        );
        expect(keys).toEqual([
          { name: "agent_sessions_id_organization_id_key" },
        ]);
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
          expect(await ofRequests(tx)).toEqual(BEFORE);
        });
      },
    );
  },
);

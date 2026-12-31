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
 * Proof for the two migrations that add what the identities and devices
 * releases left for the release after, on REAL PostgreSQL:
 * `RULES` (the keys, the permission CHECKs, the column drop, and "a system
 * row names no person" for new rows) and `OLD_ROWS` (the old system rows,
 * then the same rule checked on every row).
 *
 * The suite works on the database as it was the moment before
 * (`testing/migration-replay.ts`). Each case fills it with old rows, runs
 * the files that ship, and reads what they left, inside a transaction that
 * is always rolled back.
 */

const PROOF_URL = proofDatabaseUrl();

const RULES = "20261211183210_release_after_identities";
const OLD_ROWS = "20261211183213_audit_system_rows_name_no_person";
const SCHEMA = "release_after_identities_proof";

type Tx = Prisma.TransactionClient;

const { build, drop, onOldShape, migrate } = migrationReplay<Tx>(
  db,
  PROOF_URL ?? "",
  [RULES, OLD_ROWS],
  SCHEMA,
);
type Param = string | number | boolean | null;
/** A column's value: a bound parameter, or SQL written as it is. */
type Value = Param | { sql: string };
type Row = Record<string, Value>;

const NOW: Value = { sql: "CURRENT_TIMESTAMP" };
const at = (stamp: string): Value => ({ sql: `TIMESTAMP '${stamp}'` });
const permissions = (...held: string[]): Value => ({
  sql: `ARRAY[${held.map((one) => `'${one}'`).join(", ")}]::text[]`,
});

const insert = async (tx: Tx, table: string, row: Row) => {
  const params: Param[] = [];
  const values = Object.values(row).map((value) => {
    if (typeof value === "object" && value !== null) return value.sql;
    params.push(value);
    return `$${params.length}`;
  });
  const columns = Object.keys(row).map((column) => `"${column}"`);
  await tx.$executeRawUnsafe(
    `INSERT INTO "${table}" (${columns.join(", ")}) VALUES (${values.join(", ")})`,
    ...params,
  );
};

const read = <T>(tx: Tx, sql: string): Promise<T[]> =>
  tx.$queryRawUnsafe<T[]>(sql);

/** The old rows of `seed`, the migrations, then `work` on what they left. */
const migrated = (work: (tx: Tx) => Promise<void>, files?: number) =>
  onOldShape(async (tx) => {
    await seed(tx);
    await migrate(tx, files);
    await work(tx);
  });

// ── The old rows ───────────────────────────────────────────────────────────

const REVOKED_BEFORE = "2026-12-01 10:00:00";

const key = (
  tx: Tx,
  id: string,
  organizationId: string,
  userId: string,
  held: Value,
  more: Row = {},
) =>
  insert(tx, "managing_keys", {
    id,
    organization_id: organizationId,
    user_id: userId,
    token_id: `tok_${id}`,
    secret_hash: `hash_${id}`,
    name: id,
    permissions: held,
    created_via: "api",
    ...more,
  });

const session = (
  tx: Tx,
  id: string,
  organizationId: string,
  vaultId: string,
  startedByKeyId: string,
) =>
  insert(tx, "agent_sessions", {
    id,
    organization_id: organizationId,
    vault_id: vaultId,
    name: id,
    token_id: `tok_${id}`,
    secret_hash: `hash_${id}`,
    started_by_user_id: "u_dana",
    started_via: "key",
    started_by_key_id: startedByKeyId,
  });

const authKey = (tx: Tx, id: string, identityId: string, held: Value) =>
  insert(tx, "identity_auth_keys", {
    id,
    organization_id: "org_a",
    identity_id: identityId,
    token_id: `tok_${id}`,
    secret_hash: `hash_${id}`,
    name: id,
    expires_at: NOW,
    permissions: held,
  });

const auditRow = (tx: Tx, id: string, more: Row = {}) =>
  insert(tx, "audit_logs", {
    id,
    organization_id: "org_a",
    user_id: "u_dana",
    user_email: "dana@example.com",
    action: "delete",
    resource: "agent-session",
    status: "success",
    ...more,
  });

const NO_PERSON: Row = { user_id: null, user_email: null };

/**
 * Two organizations, each with a vault and a person. `org_a` holds every
 * kind of managing key a server of an older release could leave, a session
 * each started, a vault's identity and a person's device, and the kinds of
 * audit row.
 */
const seed = async (tx: Tx) => {
  for (const [organizationId, vaultId, userId] of [
    ["org_a", "v_team", "u_dana"],
    ["org_b", "v_other", "u_other"],
  ] as const) {
    await insert(tx, "organizations", {
      id: organizationId,
      name: organizationId,
      slug: organizationId,
      updated_at: NOW,
    });
    await insert(tx, "users", {
      id: userId,
      name: userId,
      email: `${userId}@example.com`,
      external_auth_id: `auth-${userId}`,
      updated_at: NOW,
    });
    await insert(tx, "vaults", {
      id: vaultId,
      name: vaultId,
      slug: vaultId,
      organization_id: organizationId,
      updated_at: NOW,
    });
  }

  await key(tx, "key_manage", "org_a", "u_dana", permissions("manage"));
  await key(tx, "key_approve", "org_a", "u_dana", permissions("approve"));
  await key(tx, "key_use", "org_a", "u_dana", permissions("use"));
  await key(tx, "key_both", "org_a", "u_dana", permissions("manage", "use"));
  await key(tx, "key_login", "org_a", "u_dana", permissions("manage"), {
    created_via: "cli_login",
    agent_kind: "claude",
  });
  await key(tx, "key_login_revoked", "org_a", "u_dana", permissions(), {
    created_via: "cli_login",
    revoked_at: at(REVOKED_BEFORE),
  });
  await key(tx, "key_other_use", "org_b", "u_other", permissions("use"));

  await session(tx, "s_manage", "org_a", "v_team", "key_manage");
  await session(tx, "s_use", "org_a", "v_team", "key_use");
  await session(tx, "s_login", "org_a", "v_team", "key_login");
  // Names a use-only key of another organization: never ended by it.
  await session(tx, "s_names_foreign_key", "org_a", "v_team", "key_other_use");

  await insert(tx, "identities", {
    id: "i_machine",
    organization_id: "org_a",
    vault_id: "v_team",
    name: "ci-runner",
  });
  await insert(tx, "identities", {
    id: "i_device",
    organization_id: "org_a",
    user_id: "u_dana",
    name: "dana-mbp",
  });
  await authKey(tx, "k_machine", "i_machine", permissions());
  await authKey(tx, "k_device", "i_device", permissions("manage"));

  await auditRow(tx, "audit_person");
  // A server of the release before identities wrote the owner in.
  await auditRow(tx, "audit_system_old", {
    actor_kind: "system",
    system_actor: "agent-session-end",
  });
  await auditRow(tx, "audit_system", {
    ...NO_PERSON,
    actor_kind: "system",
    system_actor: "retention",
  });
  await auditRow(tx, "audit_identity", {
    ...NO_PERSON,
    actor_kind: "identity",
    identity_id: "i_machine",
  });
};

beforeAll(async () => {
  if (PROOF_URL) await build();
}, 180_000);

afterAll(async () => {
  if (PROOF_URL) await drop();
});

describe.skipIf(!PROOF_URL)(
  "release after identities migrations",
  { timeout: 60_000 },
  () => {
    describe("the keys of older servers", () => {
      it("revokes a use-only key and a live sign-in key, drops use, and leaves every other key on", async () => {
        await migrated(async (tx) => {
          expect(
            await read(
              tx,
              `SELECT "id", "permissions", "revoked_at" IS NOT NULL AS "revoked"
                 FROM "managing_keys" ORDER BY "id"`,
            ),
          ).toEqual([
            { id: "key_approve", permissions: ["approve"], revoked: false },
            { id: "key_both", permissions: ["manage"], revoked: false },
            { id: "key_login", permissions: ["manage"], revoked: true },
            { id: "key_login_revoked", permissions: [], revoked: true },
            { id: "key_manage", permissions: ["manage"], revoked: false },
            { id: "key_other_use", permissions: [], revoked: true },
            { id: "key_use", permissions: [], revoked: true },
          ]);
          expect(
            await read(
              tx,
              `SELECT "revoked_at" = TIMESTAMP '${REVOKED_BEFORE}' AS "kept"
                 FROM "managing_keys" WHERE "id" = 'key_login_revoked'`,
            ),
          ).toEqual([{ kept: true }]);
        });
      });

      it("ends the sessions those keys started, inside their organization, and no other", async () => {
        await migrated(async (tx) => {
          expect(
            await read(
              tx,
              `SELECT "id", "ended_at" IS NOT NULL AS "ended"
                 FROM "agent_sessions" ORDER BY "id"`,
            ),
          ).toEqual([
            { id: "s_login", ended: true },
            { id: "s_manage", ended: false },
            { id: "s_names_foreign_key", ended: false },
            { id: "s_use", ended: true },
          ]);
        });
      });

      it("drops the sign-in key's agent label", async () => {
        await migrated(async (tx) => {
          expect(
            await read(
              tx,
              `SELECT "column_name" FROM "information_schema"."columns"
                WHERE "table_schema" = '${SCHEMA}'
                  AND "table_name" = 'managing_keys'
                  AND "column_name" = 'agent_kind'`,
            ),
          ).toEqual([]);
        });
      });
    });

    describe("the permissions a key may hold", () => {
      it.each([
        ["a managing key with use", "managing_keys", "use"],
        ["a managing key with an unknown word", "managing_keys", "admin"],
        ["a device key with approve", "identity_auth_keys", "approve"],
        ["a device key with use", "identity_auth_keys", "use"],
      ])("refuses %s", async (_, table, word) => {
        const run = migrated((tx) =>
          table === "managing_keys"
            ? key(tx, "key_bad", "org_a", "u_dana", permissions("manage", word))
            : authKey(tx, "k_bad", "i_device", permissions("manage", word)),
        );

        await expect(run).rejects.toThrow(
          new RegExp(`${table}_known_permissions_check`),
        );
      });

      it("accepts every key the release writes", async () => {
        await migrated(async (tx) => {
          await key(tx, "key_new", "org_a", "u_dana", permissions("manage"));
          await key(tx, "key_new_both", "org_a", "u_dana", {
            sql: "ARRAY['manage', 'approve']::text[]",
          });
          await authKey(tx, "k_new_device", "i_device", permissions("manage"));
          await authKey(tx, "k_new_use_only", "i_device", permissions());
          await authKey(tx, "k_new_machine", "i_machine", permissions());
        });
      });
    });

    describe("a system row names no person", () => {
      it("clears the person from an old system row, and leaves every other row as it was", async () => {
        await migrated(async (tx) => {
          expect(
            await read(
              tx,
              `SELECT "id", "user_id", "user_email", "actor_kind"
                 FROM "audit_logs" ORDER BY "id"`,
            ),
          ).toEqual([
            {
              id: "audit_identity",
              user_id: null,
              user_email: null,
              actor_kind: "identity",
            },
            {
              id: "audit_person",
              user_id: "u_dana",
              user_email: "dana@example.com",
              actor_kind: "user",
            },
            {
              id: "audit_system",
              user_id: null,
              user_email: null,
              actor_kind: "system",
            },
            {
              id: "audit_system_old",
              user_id: null,
              user_email: null,
              actor_kind: "system",
            },
          ]);
        });
      });

      it("checks the rule on every row", async () => {
        await migrated(async (tx) => {
          expect(
            await read(
              tx,
              `SELECT "convalidated" FROM "pg_constraint"
                WHERE "conname" = 'audit_logs_system_names_no_person_check'
                  AND "connamespace" = '${SCHEMA}'::regnamespace`,
            ),
          ).toEqual([{ convalidated: true }]);
        });
      });

      // The first file alone already refuses it, so no row can be written
      // between the update and the check of the second.
      it.each([
        ["the first file", 1],
        ["both files", 2],
      ])(
        "refuses a new system row with a person, after %s",
        async (_, files) => {
          const run = migrated(
            (tx) =>
              auditRow(tx, "new_system", {
                actor_kind: "system",
                system_actor: "gateway",
              }),
            files,
          );

          await expect(run).rejects.toThrow(
            /audit_logs_system_names_no_person_check/,
          );
        },
      );

      it("lets a person whose name sat on a system row only be deleted", async () => {
        await migrated(async (tx) => {
          await tx.$executeRawUnsafe(
            `DELETE FROM "audit_logs" WHERE "id" = 'audit_person'`,
          );
          await tx.$executeRawUnsafe(
            `DELETE FROM "agent_sessions" WHERE "started_by_user_id" = 'u_dana'`,
          );
          await tx.$executeRawUnsafe(
            `DELETE FROM "users" WHERE "id" = 'u_dana'`,
          );
          expect(
            await read(
              tx,
              `SELECT count(*)::int AS "rows" FROM "audit_logs"
                WHERE "actor_kind" = 'system'`,
            ),
          ).toEqual([{ rows: 2 }]);
        });
      });
    });
  },
);

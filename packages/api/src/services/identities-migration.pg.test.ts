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
 * Proof for `20261209205221_identities`, on REAL PostgreSQL: what happens
 * to the rows of a database that upgrades to it, and what its new rules
 * refuse and accept.
 *
 * The suite works on the database as it was the moment before
 * (`testing/migration-replay.ts`): every earlier migration, replayed into a
 * schema of its own. Each case fills that schema with old rows, runs the
 * file that ships, and reads what it left, inside a transaction that is
 * always rolled back. Nothing reaches the tables the other proof suites use.
 *
 * The cases follow the migration's own parts: the `use` permission, the new
 * tables, a session's starter, and an audit row's one actor. The last part
 * also proves the deploy rule: every row a server of the release before
 * still writes is accepted.
 */

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = "20261209205221_identities";
const SCHEMA = "identities_proof";

type Tx = Prisma.TransactionClient;

const { build, drop, onOldShape, migrate } = migrationReplay<Tx>(
  db,
  PROOF_URL ?? "",
  MIGRATION,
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

/** The old rows of `seed`, the migration, then `work` on what it left. */
const migrated = (work: (tx: Tx) => Promise<void>) =>
  onOldShape(async (tx) => {
    await seed(tx);
    await migrate(tx);
    await work(tx);
  });

// ── The old rows ───────────────────────────────────────────────────────────

const ENDED_BEFORE = "2026-11-01 10:00:00";
const REVOKED_BEFORE = "2026-11-02 10:00:00";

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
    created_via: "cli_login",
    ...more,
  });

const session = (
  tx: Tx,
  id: string,
  organizationId: string,
  vaultId: string,
  more: Row = {},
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
    ...more,
  });

/** An audit row as a server of the release before writes it. */
const oldAuditRow = (tx: Tx, id: string, more: Row = {}) =>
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

const SYSTEM_METADATA = '{"by": "system", "sessionId": "s_1"}';

/**
 * Two organizations, each with a vault and a person. `org_a` holds every
 * kind of key, a session each started, and the two kinds of old audit row.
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

  await key(tx, "key_use", "org_a", "u_dana", permissions("use"));
  await key(tx, "key_use_revoked", "org_a", "u_dana", permissions("use"), {
    revoked_at: at(REVOKED_BEFORE),
  });
  await key(tx, "key_manage", "org_a", "u_dana", permissions("manage"));
  await key(tx, "key_both", "org_a", "u_dana", permissions("manage", "use"));
  await key(
    tx,
    "key_use_approve",
    "org_a",
    "u_dana",
    permissions("use", "approve"),
  );
  await key(tx, "key_other_use", "org_b", "u_other", permissions("use"));

  await session(tx, "s_use_live", "org_a", "v_team", {
    started_by_key_id: "key_use",
  });
  await session(tx, "s_use_ended", "org_a", "v_team", {
    started_by_key_id: "key_use",
    ended_at: at(ENDED_BEFORE),
  });
  await session(tx, "s_manage", "org_a", "v_team", {
    started_by_key_id: "key_manage",
  });
  await session(tx, "s_both", "org_a", "v_team", {
    started_by_key_id: "key_both",
  });
  await session(tx, "s_dashboard", "org_a", "v_team", {
    started_via: "dashboard",
  });
  // Names a use-only key of another organization: never ended by it.
  await session(tx, "s_names_foreign_key", "org_a", "v_team", {
    started_by_key_id: "key_other_use",
  });

  await oldAuditRow(tx, "audit_person");
  await oldAuditRow(tx, "audit_system", {
    actor_kind: "system",
    system_actor: "agent-session-end",
    metadata: { sql: `'${SYSTEM_METADATA}'::jsonb` },
  });
};

beforeAll(async () => {
  if (PROOF_URL) await build();
}, 180_000);

afterAll(async () => {
  if (PROOF_URL) await drop();
});

describe.skipIf(!PROOF_URL)("identities migration", { timeout: 60_000 }, () => {
  describe("the use permission", () => {
    it("revokes a key that could only use, and leaves every other key on", async () => {
      await migrated(async (tx) => {
        const keys = await read<{
          id: string;
          permissions: string[];
          revoked: boolean;
        }>(
          tx,
          `SELECT "id", "permissions", "revoked_at" IS NOT NULL AS "revoked"
             FROM "managing_keys" ORDER BY "id"`,
        );
        expect(keys).toEqual([
          { id: "key_both", permissions: ["manage"], revoked: false },
          { id: "key_manage", permissions: ["manage"], revoked: false },
          { id: "key_other_use", permissions: [], revoked: true },
          { id: "key_use", permissions: [], revoked: true },
          { id: "key_use_approve", permissions: ["approve"], revoked: false },
          { id: "key_use_revoked", permissions: [], revoked: true },
        ]);
      });
    });

    it("keeps the moment a use-only key was revoked before", async () => {
      await migrated(async (tx) => {
        expect(
          await read(
            tx,
            `SELECT "revoked_at" = TIMESTAMP '${REVOKED_BEFORE}' AS "kept"
               FROM "managing_keys" WHERE "id" = 'key_use_revoked'`,
          ),
        ).toEqual([{ kept: true }]);
      });
    });

    it("ends the sessions a use-only key started, inside its organization, and no other", async () => {
      await migrated(async (tx) => {
        const sessions = await read<{ id: string; ended: boolean }>(
          tx,
          `SELECT "id", "ended_at" IS NOT NULL AS "ended"
             FROM "agent_sessions" ORDER BY "id"`,
        );
        expect(sessions).toEqual([
          { id: "s_both", ended: false },
          { id: "s_dashboard", ended: false },
          { id: "s_manage", ended: false },
          { id: "s_names_foreign_key", ended: false },
          { id: "s_use_ended", ended: true },
          { id: "s_use_live", ended: true },
        ]);
        expect(
          await read(
            tx,
            `SELECT "ended_at" = TIMESTAMP '${ENDED_BEFORE}' AS "kept"
               FROM "agent_sessions" WHERE "id" = 's_use_ended'`,
          ),
        ).toEqual([{ kept: true }]);
      });
    });
  });

  describe("identities", () => {
    const identity = (more: Row): Row => ({
      id: "i_1",
      organization_id: "org_a",
      name: "ci-runner",
      ...more,
    });

    it.each([
      ["a vault and a person", { vault_id: "v_team", user_id: "u_dana" }],
      ["no owner", {}],
    ])("refuse an identity with %s", async (_, owners: Row) => {
      const run = migrated((tx) => insert(tx, "identities", identity(owners)));

      await expect(run).rejects.toThrow(/identities_one_owner_check/);
    });

    it("refuse a vault's identity in another organization than its vault's", async () => {
      const run = migrated((tx) =>
        insert(
          tx,
          "identities",
          identity({ organization_id: "org_b", vault_id: "v_team" }),
        ),
      );

      await expect(run).rejects.toThrow(/identities_vault_in_org_fkey/);
    });

    it.each([
      [
        "a vault's identities",
        { vault_id: "v_team" },
        /Key \(vault_id, name\)=.* already exists/,
      ],
      [
        "a person's computers",
        { user_id: "u_dana" },
        /Key \(organization_id, user_id, name\)=.* already exists/,
      ],
    ])(
      "keep a name to one live row among %s, and free it on delete",
      async (_, owner: Row, taken) => {
        await migrated(async (tx) => {
          await insert(tx, "identities", identity({ ...owner, id: "i_gone" }));
          await tx.$executeRawUnsafe(
            `UPDATE "identities" SET "deleted_at" = CURRENT_TIMESTAMP
              WHERE "id" = 'i_gone'`,
          );
          await insert(tx, "identities", identity(owner));
        });

        const run = migrated(async (tx) => {
          await insert(tx, "identities", identity(owner));
          await insert(tx, "identities", identity({ ...owner, id: "i_2" }));
        });
        await expect(run).rejects.toThrow(taken);
      },
    );

    const authKey = (id: string, more: Row = {}): Row => ({
      id,
      organization_id: "org_a",
      identity_id: "i_1",
      token_id: `tok_${id}`,
      secret_hash: `hash_${id}`,
      name: "laptop",
      expires_at: NOW,
      ...more,
    });

    it("keep an auth key's name to one live key of its identity, and free it on revoke", async () => {
      await migrated(async (tx) => {
        await insert(tx, "identities", identity({ vault_id: "v_team" }));
        await insert(
          tx,
          "identity_auth_keys",
          authKey("k_gone", { revoked_at: NOW }),
        );
        await insert(tx, "identity_auth_keys", authKey("k_1"));
      });

      const run = migrated(async (tx) => {
        await insert(tx, "identities", identity({ vault_id: "v_team" }));
        await insert(tx, "identity_auth_keys", authKey("k_1"));
        await insert(tx, "identity_auth_keys", authKey("k_2"));
      });
      await expect(run).rejects.toThrow(
        /Key \(identity_id, name\)=.* already exists/,
      );
    });

    it("refuse an auth key in another organization than its identity's", async () => {
      const run = migrated(async (tx) => {
        await insert(tx, "identities", identity({ vault_id: "v_team" }));
        await insert(
          tx,
          "identity_auth_keys",
          authKey("k_1", { organization_id: "org_b" }),
        );
      });

      await expect(run).rejects.toThrow(
        /identity_auth_keys_identity_in_org_fkey/,
      );
    });

    it("remove a vault's identities and their auth keys with the vault", async () => {
      await migrated(async (tx) => {
        await insert(tx, "identities", identity({ vault_id: "v_team" }));
        await insert(tx, "identity_auth_keys", authKey("k_1"));
        await tx.$executeRawUnsafe(
          `DELETE FROM "agent_sessions" WHERE "vault_id" = 'v_team'`,
        );
        await tx.$executeRawUnsafe(
          `DELETE FROM "audit_logs" WHERE "organization_id" = 'org_a'`,
        );
        await tx.$executeRawUnsafe(
          `DELETE FROM "vaults" WHERE "id" = 'v_team'`,
        );

        expect(
          await read(
            tx,
            `SELECT (SELECT count(*)::int FROM "identities") AS "identities",
                    (SELECT count(*)::int FROM "identity_auth_keys") AS "keys"`,
          ),
        ).toEqual([{ identities: 0, keys: 0 }]);
      });
    });
  });

  describe("a session's starter", () => {
    const byIdentity: Row = {
      started_by_user_id: null,
      started_via: "identity",
      started_by_identity_id: "i_1",
      started_by_auth_key_id: "k_1",
    };
    const withIdentity = (work: (tx: Tx) => Promise<void>) =>
      migrated(async (tx) => {
        await insert(tx, "identities", {
          id: "i_1",
          organization_id: "org_a",
          vault_id: "v_team",
          name: "ci-runner",
        });
        await work(tx);
      });

    it("accepts a session an identity started, and keeps it when the identity's row goes", async () => {
      await withIdentity(async (tx) => {
        await session(tx, "s_identity", "org_a", "v_team", byIdentity);
        await tx.$executeRawUnsafe(
          `DELETE FROM "identities" WHERE "id" = 'i_1'`,
        );

        expect(
          await read(
            tx,
            `SELECT "started_by_identity_id", "started_by_auth_key_id"
               FROM "agent_sessions" WHERE "id" = 's_identity'`,
          ),
        ).toEqual([
          { started_by_identity_id: null, started_by_auth_key_id: "k_1" },
        ]);
      });
    });

    it.each([
      [
        "a person and an identity",
        { started_by_user_id: "u_dana" },
        /agent_sessions_one_starter_check/,
      ],
      [
        "a managing key and an auth key",
        { started_by_key_id: "key_manage" },
        /agent_sessions_one_starting_key_check/,
      ],
    ])("refuses a session started by %s", async (_, more: Row, check) => {
      const run = withIdentity((tx) =>
        session(tx, "s_bad", "org_a", "v_team", { ...byIdentity, ...more }),
      );

      await expect(run).rejects.toThrow(check);
    });

    it("refuses a session that names an identity that is not there", async () => {
      const run = migrated((tx) =>
        session(tx, "s_bad", "org_a", "v_team", byIdentity),
      );

      await expect(run).rejects.toThrow(
        /agent_sessions_started_by_identity_id_fkey/,
      );
    });
  });

  describe("an audit row's actor", () => {
    // A server of the release before reads the user columns of every row
    // as required, so an old system row keeps the owner it carries.
    it("leaves every old row as it was, a system row with its person too", async () => {
      await migrated(async (tx) => {
        expect(
          await read(
            tx,
            `SELECT "id", "user_id", "user_email", "actor_kind",
                    "system_actor", "identity_id", "metadata"::text AS "metadata"
               FROM "audit_logs" ORDER BY "id"`,
          ),
        ).toEqual([
          {
            id: "audit_person",
            user_id: "u_dana",
            user_email: "dana@example.com",
            actor_kind: "user",
            system_actor: null,
            identity_id: null,
            metadata: null,
          },
          {
            id: "audit_system",
            user_id: "u_dana",
            user_email: "dana@example.com",
            actor_kind: "system",
            system_actor: "agent-session-end",
            identity_id: null,
            metadata: SYSTEM_METADATA,
          },
        ]);
      });
    });

    const NO_PERSON: Row = { user_id: null, user_email: null };

    it("accepts the three actors, each with no other in the row", async () => {
      await migrated(async (tx) => {
        await oldAuditRow(tx, "new_person");
        await oldAuditRow(tx, "new_system", {
          ...NO_PERSON,
          actor_kind: "system",
          system_actor: "retention",
        });
        await oldAuditRow(tx, "new_identity", {
          ...NO_PERSON,
          actor_kind: "identity",
          identity_id: "i_1",
        });
      });
    });

    // The deploy rule: these servers keep writing for some minutes after
    // the migration ran, and none of their rows may be refused.
    it("accepts a system row with the owner in it, as the release before writes it", async () => {
      await migrated((tx) =>
        oldAuditRow(tx, "old_system", {
          actor_kind: "system",
          system_actor: "gateway",
        }),
      );
    });

    it.each([
      [
        "a person's row with no person",
        { ...NO_PERSON },
        /audit_logs_user_actor_check/,
      ],
      [
        "a system row that names no system actor",
        { actor_kind: "system" },
        /audit_logs_system_actor_check/,
      ],
      [
        "a person's row that names a system actor",
        { system_actor: "retention" },
        /audit_logs_system_actor_check/,
      ],
      [
        "an identity's row that names no identity",
        { ...NO_PERSON, actor_kind: "identity" },
        /audit_logs_identity_actor_check/,
      ],
      [
        "a person's row that names an identity",
        { identity_id: "i_1" },
        /audit_logs_identity_actor_check/,
      ],
      [
        "an identity's row with a person in it",
        { actor_kind: "identity", identity_id: "i_1" },
        /audit_logs_identity_names_no_person_check/,
      ],
      [
        "a person's id with no email",
        { user_email: null, actor_kind: "system", system_actor: "retention" },
        /audit_logs_user_columns_together_check/,
      ],
      [
        "an actor of an unknown kind",
        { actor_kind: "service" },
        /audit_logs_actor_kind_check/,
      ],
    ])("refuses %s", async (_, more: Row, check) => {
      const run = migrated((tx) => oldAuditRow(tx, "bad", more));

      await expect(run).rejects.toThrow(check);
    });

    it("still refuses to delete a person an audit row names", async () => {
      const run = migrated(async (tx) => {
        await tx.$executeRawUnsafe(`DELETE FROM "users" WHERE "id" = 'u_dana'`);
      });

      await expect(run).rejects.toThrow(/audit_logs_user_id_fkey/);
    });
  });
});

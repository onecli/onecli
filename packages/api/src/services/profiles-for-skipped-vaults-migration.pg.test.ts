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
 * Proof for `20261207194256_profiles_for_skipped_vaults`, on REAL
 * PostgreSQL: a vault the 3.0 move skipped gets the empty access profile
 * every new vault gets, when nobody can use it any more, so the upgrade to
 * the services migration goes through. Every other vault is left as it is,
 * and the services migration's guard still refuses one without a profile.
 *
 * The suite works on the database as the 3.0 release left it
 * (`testing/migration-replay.ts`): every earlier migration, replayed into a
 * schema of its own, inside a transaction that is always rolled back.
 */

const PROOF_URL = proofDatabaseUrl();

const MIGRATION = "20261207194256_profiles_for_skipped_vaults";
const SERVICES = "20261207194257_services_agent_sessions";
const SCHEMA = "profiles_for_skipped_vaults_proof";

type Tx = Prisma.TransactionClient;

const { build, drop, onOldShape, migrate } = migrationReplay<Tx>(
  db,
  PROOF_URL ?? "",
  MIGRATION,
  SCHEMA,
);
// Only its file is read: the schema it runs in is the one above.
const services = migrationReplay<Tx>(
  db,
  PROOF_URL ?? "",
  SERVICES,
  `${SCHEMA}_unused`,
);

type Param = string | null;
/** A column's value: a bound parameter, or SQL written as it is. */
type Value = Param | { sql: string };
type Row = Record<string, Value>;

const NOW: Value = { sql: "CURRENT_TIMESTAMP" };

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

// ── The old rows ───────────────────────────────────────────────────────────

const organization = (tx: Tx, id: string) =>
  insert(tx, "organizations", { id, name: id, slug: id, updated_at: NOW });

const member = async (
  tx: Tx,
  organizationId: string,
  userId: string,
  status: "active" | "suspended",
) => {
  await insert(tx, "users", {
    id: userId,
    name: userId,
    email: `${userId}@example.com`,
    external_auth_id: `auth-${userId}`,
    updated_at: NOW,
  });
  await insert(tx, "organization_members", {
    organization_id: organizationId,
    user_id: userId,
    user_email: `${userId}@example.com`,
    role: "owner",
    status,
  });
};

/** A vault the 3.0 move skipped: no access profile. */
const skippedVault = (tx: Tx, id: string, organizationId: string) =>
  insert(tx, "vaults", {
    id,
    name: id,
    slug: id,
    organization_id: organizationId,
    updated_at: NOW,
  });

/** A vault the 3.0 move moved: with its access profile. */
const movedVault = async (tx: Tx, id: string, organizationId: string) => {
  await skippedVault(tx, id, organizationId);
  await insert(tx, "access_profiles", {
    id: `profile_${id}`,
    organization_id: organizationId,
  });
  await insert(tx, "access_profile_vaults", {
    access_profile_id: `profile_${id}`,
    vault_id: id,
    organization_id: organizationId,
  });
};

/** An agent in a vault, with its key. `revoked`: the key no longer works. */
const agentWithKey = async (
  tx: Tx,
  id: string,
  vaultId: string,
  organizationId: string,
  revoked: boolean,
) => {
  await insert(tx, "agents", {
    id,
    name: id,
    identifier: id,
    vault_id: vaultId,
    updated_at: NOW,
  });
  await insert(tx, "agent_credentials", {
    id: `cred_${id}`,
    organization_id: organizationId,
    agent_id: id,
    token_id: `tok_${id}`,
    secret_hash: `hash_${id}`,
    created_via: "session",
    created_by: "u_someone",
    revoked_at: revoked ? { sql: "TIMESTAMP '2026-11-20 00:00:00'" } : null,
  });
};

/**
 * Four organizations:
 *  - org_gone: everyone suspended, every key revoked. Two skipped vaults,
 *    one moved.
 *  - org_empty: nobody left in it, no key. One skipped vault.
 *  - org_live: one person not suspended. One skipped vault, one moved.
 *  - org_keyed: everyone suspended, one key not revoked. One skipped vault.
 */
const seed = async (tx: Tx) => {
  for (const id of ["org_gone", "org_empty", "org_live", "org_keyed"]) {
    await organization(tx, id);
  }
  await member(tx, "org_gone", "u_gone_1", "suspended");
  await member(tx, "org_gone", "u_gone_2", "suspended");
  await member(tx, "org_live", "u_live", "active");
  await member(tx, "org_live", "u_live_suspended", "suspended");
  await member(tx, "org_keyed", "u_keyed", "suspended");

  await skippedVault(tx, "v_gone_a", "org_gone");
  await skippedVault(tx, "v_gone_b", "org_gone");
  await movedVault(tx, "v_gone_moved", "org_gone");
  await skippedVault(tx, "v_empty", "org_empty");
  await skippedVault(tx, "v_live", "org_live");
  await movedVault(tx, "v_live_moved", "org_live");
  await skippedVault(tx, "v_keyed", "org_keyed");

  await agentWithKey(tx, "a_gone", "v_gone_a", "org_gone", true);
  await agentWithKey(tx, "a_keyed", "v_keyed", "org_keyed", false);
  await agentWithKey(tx, "a_keyed_old", "v_keyed", "org_keyed", true);
};

/** Takes the vaults that make the services guard refuse out of the seed. */
const withoutLiveOrganizations = async (tx: Tx) => {
  await tx.$executeRawUnsafe(
    `DELETE FROM "agent_credentials" WHERE "agent_id" IN ('a_keyed', 'a_keyed_old')`,
  );
  await tx.$executeRawUnsafe(
    `DELETE FROM "agents" WHERE "id" IN ('a_keyed', 'a_keyed_old')`,
  );
  await tx.$executeRawUnsafe(
    `DELETE FROM "vaults" WHERE "id" IN ('v_live', 'v_keyed')`,
  );
};

// ── What it left ───────────────────────────────────────────────────────────

interface Link {
  vault: string;
  linkOrganization: string;
  profileOrganization: string;
  profile: string;
}

const links = async (tx: Tx): Promise<Link[]> =>
  tx.$queryRawUnsafe<Link[]>(
    `SELECT apv."vault_id" AS "vault",
            apv."organization_id" AS "linkOrganization",
            ap."organization_id" AS "profileOrganization",
            ap."id" AS "profile"
       FROM "access_profile_vaults" apv
       JOIN "access_profiles" ap ON ap."id" = apv."access_profile_id"
      ORDER BY apv."vault_id"`,
  );

const count = async (tx: Tx, table: string): Promise<number> => {
  const [row] = await tx.$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS "n" FROM "${table}"`,
  );
  return row?.n ?? -1;
};

const tableExists = async (tx: Tx, table: string): Promise<boolean> => {
  const [row] = await tx.$queryRawUnsafe<{ found: boolean }[]>(
    `SELECT to_regclass($1) IS NOT NULL AS "found"`,
    table,
  );
  return row?.found ?? false;
};

beforeAll(async () => {
  if (PROOF_URL) await build();
}, 180_000);

afterAll(async () => {
  if (PROOF_URL) await drop();
});

describe.skipIf(!PROOF_URL)(
  "profiles_for_skipped_vaults migration",
  { timeout: 60_000 },
  () => {
    it("starts from the database as the 3.0 release left it: agent keys, and no sessions", async () => {
      await onOldShape(async (tx) => {
        expect(await tableExists(tx, "agent_credentials")).toBe(true);
        expect(await tableExists(tx, "agent_sessions")).toBe(false);
      });
    });

    it("gives each skipped vault of an organization nobody can use its own empty profile, in that organization", async () => {
      await onOldShape(async (tx) => {
        await seed(tx);
        await migrate(tx);

        const made = (await links(tx)).filter((link) =>
          ["v_gone_a", "v_gone_b", "v_empty"].includes(link.vault),
        );
        expect(
          made.map(({ vault, linkOrganization, profileOrganization }) => ({
            vault,
            linkOrganization,
            profileOrganization,
          })),
        ).toEqual([
          {
            vault: "v_empty",
            linkOrganization: "org_empty",
            profileOrganization: "org_empty",
          },
          {
            vault: "v_gone_a",
            linkOrganization: "org_gone",
            profileOrganization: "org_gone",
          },
          {
            vault: "v_gone_b",
            linkOrganization: "org_gone",
            profileOrganization: "org_gone",
          },
        ]);
        // One profile each, never shared.
        expect(new Set(made.map((link) => link.profile)).size).toBe(3);
        // Empty: nothing attached to it, no rule names it.
        const [attached] = await tx.$queryRawUnsafe<{ n: number }[]>(
          `SELECT (SELECT count(*) FROM "access_profile_agents" WHERE "access_profile_id" = ANY($1::text[]))
                + (SELECT count(*) FROM "policy_rule_identities" WHERE "access_profile_id" = ANY($1::text[])) AS "n"`,
          made.map((link) => link.profile),
        );
        expect(Number(attached?.n)).toBe(0);
      });
    });

    it("leaves a skipped vault alone when someone in its organization is not suspended", async () => {
      await onOldShape(async (tx) => {
        await seed(tx);
        await migrate(tx);

        const vaults = (await links(tx)).map((link) => link.vault);
        expect(vaults).not.toContain("v_live");
        expect(vaults).toContain("v_live_moved");
      });
    });

    it("leaves a skipped vault alone when an agent key of its organization is not revoked", async () => {
      await onOldShape(async (tx) => {
        await seed(tx);
        await migrate(tx);

        expect((await links(tx)).map((link) => link.vault)).not.toContain(
          "v_keyed",
        );
      });
    });

    it("leaves a vault that has a profile as it is", async () => {
      await onOldShape(async (tx) => {
        await seed(tx);
        await migrate(tx);

        // One in an organization nobody can use, one in an organization
        // someone can.
        expect(
          (await links(tx)).filter((link) =>
            ["v_gone_moved", "v_live_moved"].includes(link.vault),
          ),
        ).toEqual([
          {
            vault: "v_gone_moved",
            linkOrganization: "org_gone",
            profileOrganization: "org_gone",
            profile: "profile_v_gone_moved",
          },
          {
            vault: "v_live_moved",
            linkOrganization: "org_live",
            profileOrganization: "org_live",
            profile: "profile_v_live_moved",
          },
        ]);
        // The two moved vaults' profiles, and one for each of the three
        // skipped vaults nobody can use: no other.
        expect(await count(tx, "access_profiles")).toBe(5);
      });
    });

    it("adds nothing when it runs a second time", async () => {
      await onOldShape(async (tx) => {
        await seed(tx);
        await migrate(tx);
        const once = await links(tx);
        await migrate(tx);

        expect(await links(tx)).toEqual(once);
        expect(await count(tx, "access_profiles")).toBe(5);
      });
    });

    it("lets the services migration run after it when every vault left without a profile is one nobody can use", async () => {
      await onOldShape(async (tx) => {
        await seed(tx);
        await withoutLiveOrganizations(tx);
        await migrate(tx);
        await services.migrate(tx);

        expect(await tableExists(tx, "agent_sessions")).toBe(true);
        expect((await links(tx)).map((link) => link.vault)).toEqual([
          "v_empty",
          "v_gone_a",
          "v_gone_b",
          "v_gone_moved",
          "v_live_moved",
        ]);
      });
    });

    it("still lets the services migration refuse a vault someone can use", async () => {
      const run = onOldShape(async (tx) => {
        await seed(tx);
        await migrate(tx);
        await services.migrate(tx);
      });

      // v_live and v_keyed.
      await expect(run).rejects.toThrow(/2 vault\(s\) have no access profile/);
    });

    it("refuses the upgrade without it, on the same rows", async () => {
      const run = onOldShape(async (tx) => {
        await seed(tx);
        await withoutLiveOrganizations(tx);
        await services.migrate(tx);
      });

      await expect(run).rejects.toThrow(/3 vault\(s\) have no access profile/);
    });

    it("changes nothing on a database that ran the services migration first", async () => {
      await onOldShape(async (tx) => {
        await seed(tx);
        await withoutLiveOrganizations(tx);
        // A database whose skipped vaults were given their profiles by
        // hand before the services migration ran.
        for (const vault of ["v_gone_a", "v_gone_b", "v_empty"]) {
          const organizationId = vault === "v_empty" ? "org_empty" : "org_gone";
          await insert(tx, "access_profiles", {
            id: `by_hand_${vault}`,
            organization_id: organizationId,
          });
          await insert(tx, "access_profile_vaults", {
            access_profile_id: `by_hand_${vault}`,
            vault_id: vault,
            organization_id: organizationId,
          });
        }
        await services.migrate(tx);
        const before = await links(tx);
        expect(await tableExists(tx, "agent_credentials")).toBe(false);

        await migrate(tx);

        expect(await links(tx)).toEqual(before);
        expect(await count(tx, "access_profiles")).toBe(5);
      });
    });
  },
);

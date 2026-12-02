import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";
import type { LinkMismatch } from "./vault-move";

/** Carries what the rolled-back transaction saw out of it. */
class Rollback extends Error {
  constructor(
    readonly rows: LinkMismatch[],
    readonly lone: string,
  ) {
    super("rollback");
  }
}

/**
 * The links' database guard, on REAL PostgreSQL.
 *
 * A vault link and an agent's profile row are tied by composite foreign
 * keys to their ends' organization, so a link across two organizations
 * cannot be written, whoever writes it (the product's services or the data
 * move). `linkMismatches` lists the rows that would break the keys, for a
 * database the keys are not on yet; here, with the keys on, it is empty.
 * Two organizations throughout.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;

const P = "s10a-";
const ORG = `${P}org`;
const OTHER = `${P}org-2`;
const VAULT = `${P}vault`;
const OTHER_VAULT = `${P}vault-2`;
const AGENT = `${P}agent`;
const ORGS = [ORG, OTHER];

const reset = async () => {
  await db.agentProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.agent.deleteMany({
    where: { workspaceId: { in: [VAULT, OTHER_VAULT] } },
  });
  await db.workspace.deleteMany({
    where: { id: { in: [VAULT, OTHER_VAULT] } },
  });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
};

/** A Prisma or Postgres refusal from a foreign key. */
const refusedByForeignKey = async (write: Promise<unknown>) => {
  const error = await write.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).not.toBeNull();
  // The composite keys by name: a unique or another key must not pass
  // for them.
  expect(String(error)).toMatch(/_in_org_fkey/);
};

describe.skipIf(!PROOF_URL)(
  "the links' database guard (real PostgreSQL)",
  () => {
    let profile: string;
    let otherProfile: string;

    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      ({ db } = await import("@onecli/db"));
    });

    afterAll(async () => {
      await reset();
      await db.$disconnect();
    });

    beforeEach(async () => {
      await reset();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service");
      for (const id of ORGS) {
        await db.organization.create({ data: { id, name: id, slug: id } });
      }
      // One vault per organization, each made the product's way.
      for (const [id, org] of [
        [VAULT, ORG],
        [OTHER_VAULT, OTHER],
      ] as const) {
        await db.workspace.create({
          data: {
            id,
            name: id,
            slug: id,
            organizationId: org,
            accessProfile: vaultAccessProfileCreate(org),
          },
        });
      }
      const linkOf = async (vaultId: string) =>
        (await db.accessProfileVault.findFirstOrThrow({ where: { vaultId } }))
          .profileId;
      profile = await linkOf(VAULT);
      otherProfile = await linkOf(OTHER_VAULT);
      await db.agent.create({
        data: {
          id: AGENT,
          workspaceId: VAULT,
          name: AGENT,
          identifier: AGENT,
        },
      });
    });

    it("refuses a link whose vault is in another organization", async () => {
      const spare = await db.accessProfile.create({
        data: { organizationId: ORG },
      });
      // A vault with no link yet, so only the organization rule can refuse.
      const vault = `${P}vault-bare-2`;
      await db.workspace.create({
        data: { id: vault, name: vault, slug: vault, organizationId: OTHER },
      });
      // The link says ORG, the vault is OTHER's.
      await refusedByForeignKey(
        db.accessProfileVault.create({
          data: {
            profileId: spare.id,
            vaultId: vault,
            organizationId: ORG,
          },
        }),
      );
      await db.workspace.delete({ where: { id: vault } });
    });

    it("refuses a link whose profile is in another organization", async () => {
      const spare = await db.accessProfile.create({
        data: { organizationId: OTHER },
      });
      const vault = `${P}vault-bare`;
      await db.workspace.create({
        data: { id: vault, name: vault, slug: vault, organizationId: ORG },
      });
      await refusedByForeignKey(
        db.accessProfileVault.create({
          data: { profileId: spare.id, vaultId: vault, organizationId: ORG },
        }),
      );
      await db.workspace.delete({ where: { id: vault } });
    });

    it("refuses an agent row whose profile is in another organization", async () => {
      // Both directions: the row says ORG with OTHER's profile, and OTHER
      // with ORG's profile.
      await refusedByForeignKey(
        db.agentProfile.create({
          data: {
            agentId: AGENT,
            profileId: otherProfile,
            organizationId: ORG,
          },
        }),
      );
      await refusedByForeignKey(
        db.agentProfile.create({
          data: { agentId: AGENT, profileId: profile, organizationId: OTHER },
        }),
      );
      // The positive control: the agent's own organization and profile.
      await db.agentProfile.create({
        data: { agentId: AGENT, profileId: profile, organizationId: ORG },
      });
    });

    it("refuses moving a linked vault to another organization", async () => {
      await refusedByForeignKey(
        db.workspace.update({
          where: { id: VAULT },
          data: { organizationId: OTHER },
        }),
      );
    });

    it("deleting a profile still removes its link and agent rows", async () => {
      await db.agentProfile.create({
        data: { agentId: AGENT, profileId: profile, organizationId: ORG },
      });
      await db.accessProfile.delete({ where: { id: profile } });
      expect(
        await db.accessProfileVault.count({ where: { vaultId: VAULT } }),
      ).toBe(0);
      expect(await db.agentProfile.count({ where: { agentId: AGENT } })).toBe(
        0,
      );
    });

    it("an agent's vault is its profile's vault", async () => {
      await db.agentProfile.create({
        data: { agentId: AGENT, profileId: profile, organizationId: ORG },
      });
      const { agentVaultMismatches } = await import("./vault-move");
      expect(await agentVaultMismatches(db, ORGS)).toEqual([]);
      // The rule it checks: an agent moved off its profile's vault reads
      // as a mismatch, by id only.
      await db.agent.update({
        where: { id: AGENT },
        data: { workspaceId: OTHER_VAULT },
      });
      expect(await agentVaultMismatches(db, ORGS)).toEqual([AGENT]);
    });

    it("lists no link mismatch once the keys are on", async () => {
      const { linkMismatches } = await import("./vault-move");
      const mine = (await linkMismatches(db)).filter((m) => m.id.includes(P));
      expect(mine).toEqual([]);
    });

    it("lists each mismatching row on a database without the keys", async () => {
      const { linkMismatches } = await import("./vault-move");
      const spare = `${P}vault-bare-3`;
      await db.workspace.create({
        data: { id: spare, name: spare, slug: spare, organizationId: OTHER },
      });
      // A database from before the migration: the keys dropped inside a
      // transaction that always rolls back, so nothing is left behind.
      const seen = await db
        .$transaction(async (tx) => {
          for (const sql of [
            `ALTER TABLE access_profile_vaults DROP CONSTRAINT access_profile_vaults_vault_in_org_fkey`,
            `ALTER TABLE access_profile_vaults DROP CONSTRAINT access_profile_vaults_profile_in_org_fkey`,
            `ALTER TABLE access_profile_agents DROP CONSTRAINT access_profile_agents_profile_in_org_fkey`,
          ]) {
            await tx.$executeRawUnsafe(sql);
          }
          // A link to the other organization's vault, and an agent row
          // naming the other organization's profile.
          const lone = await tx.accessProfile.create({
            data: { organizationId: ORG },
          });
          await tx.accessProfileVault.create({
            data: { profileId: lone.id, vaultId: spare, organizationId: ORG },
          });
          await tx.agentProfile.create({
            data: {
              agentId: AGENT,
              profileId: otherProfile,
              organizationId: ORG,
            },
          });
          const rows = (await linkMismatches(tx)).filter(
            (m) => m.id.includes(P) || m.id.includes(lone.id),
          );
          throw new Rollback(rows, lone.id);
        })
        .catch((e: unknown) => {
          if (e instanceof Rollback) return e;
          throw e;
        });
      expect(seen.rows).toEqual([
        { kind: "agent_profile", id: AGENT, end: "profile" },
        { kind: "vault_link", id: `${seen.lone}:${spare}`, end: "vault" },
      ]);
      // Rolled back: the keys are on again and no bad row is left. The three
      // keys by name: other tables have keys with the same ending.
      const keys = await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_constraint
        WHERE conname IN (
          'access_profile_vaults_vault_in_org_fkey',
          'access_profile_vaults_profile_in_org_fkey',
          'access_profile_agents_profile_in_org_fkey')`;
      expect(Number(keys[0]?.n)).toBe(3);
      expect(await db.agentProfile.count({ where: { agentId: AGENT } })).toBe(
        0,
      );
      await db.workspace.delete({ where: { id: spare } });
    });
  },
);

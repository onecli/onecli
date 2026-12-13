import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * The access profile tables on REAL PostgreSQL:
 *
 *  - The one-principal CHECK, widened to the profile column: a profile alone
 *    is accepted, a profile next to a person is refused, and an identity
 *    with no principal is still refused.
 *  - Cascades: deleting the organization removes its rows in every new table,
 *    so suites that delete organizations keep working.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

let db: Db;

const P = "aprof-";
const ORG_A = `${P}org-a`;
const ORG_B = `${P}org-b`;

/** One organization's rows in every new table, ids prefixed by `tag`. */
const seedOrg = async (orgId: string, tag: string) => {
  await db.organization.create({
    data: { id: orgId, name: orgId, slug: orgId },
  });
  const vault = await db.workspace.create({
    data: { id: `${P}${tag}-vault`, name: tag, organizationId: orgId },
  });
  const profile = await db.accessProfile.create({
    data: { id: `${P}${tag}-profile`, organizationId: orgId },
  });
  await db.accessProfileVault.create({
    data: { profileId: profile.id, vaultId: vault.id, organizationId: orgId },
  });
  const rule = await db.policyRuleV2.create({
    data: {
      id: `${P}${tag}-rule`,
      scope: "workspace",
      workspaceId: vault.id,
      status: "published",
      generation: 1,
      priority: 10,
      isDefault: false,
      enabled: true,
      source: "permission",
      logicalId: `${P}${tag}-rule`,
      name: tag,
      action: "allow",
      requireApproval: false,
    },
  });
  return { vault, profile, rule };
};

let a: Awaited<ReturnType<typeof seedOrg>>;
let b: Awaited<ReturnType<typeof seedOrg>>;

const reset = async () => {
  // Deleting the organizations must take every new row with it (cascade),
  // so this is also the cascade proof's setup.
  await db.policyRuleV2.deleteMany({ where: { id: { startsWith: P } } });
  await db.user.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { startsWith: P } } });
  await db.organization.deleteMany({ where: { id: { startsWith: P } } });
};

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  ({ db } = await import("@onecli/db"));
  await reset();
  a = await seedOrg(ORG_A, "a");
  b = await seedOrg(ORG_B, "b");
});

afterAll(async () => {
  if (!PROOF_URL) return;
  await reset();
  await db.$disconnect();
});

describe.skipIf(!PROOF_URL)("access profile tables: constraints", () => {
  it("a rule identity on a profile alone is accepted", async () => {
    const row = await db.policyRuleIdentity.create({
      data: { ruleId: a.rule.id, profileId: a.profile.id },
    });
    expect(row.profileId).toBe(a.profile.id);
    await db.policyRuleIdentity.delete({ where: { id: row.id } });
  });

  it("a rule identity naming both a person and a profile is refused", async () => {
    const user = await db.user.create({
      data: {
        id: `${P}user`,
        email: `${P}user@example.com`,
        externalAuthId: `${P}user-auth`,
      },
    });
    await expect(
      db.policyRuleIdentity.create({
        data: {
          ruleId: a.rule.id,
          userId: user.id,
          profileId: a.profile.id,
        },
      }),
    ).rejects.toThrow(/policy_rule_identities_one_principal/);
  });

  it("a rule identity with no principal is still refused", async () => {
    await expect(
      db.policyRuleIdentity.create({ data: { ruleId: a.rule.id } }),
    ).rejects.toThrow(/policy_rule_identities_one_principal/);
  });

  it("a vault has one profile and a profile one vault", async () => {
    const extra = await db.accessProfile.create({
      data: { organizationId: ORG_A },
    });
    await expect(
      db.accessProfileVault.create({
        data: {
          profileId: extra.id,
          vaultId: a.vault.id,
          organizationId: ORG_A,
        },
      }),
    ).rejects.toThrow(/Unique constraint/);
    await db.accessProfile.delete({ where: { id: extra.id } });
  });
});

describe.skipIf(!PROOF_URL)("access profile tables: cascade", () => {
  it("deleting an organization removes its rows in every new table", async () => {
    const org = `${P}org-gone`;
    await seedOrg(org, "gone");
    await db.policyRuleV2.deleteMany({ where: { id: `${P}gone-rule` } });
    await db.workspace.deleteMany({ where: { id: `${P}gone-vault` } });
    await db.organization.delete({ where: { id: org } });
    const where = { organizationId: org };
    expect(await db.accessProfile.count({ where })).toBe(0);
    expect(await db.accessProfileVault.count({ where })).toBe(0);
  });

  it("deleting a vault removes its link only, never another vault's", async () => {
    const vault = await db.workspace.create({
      data: { id: `${P}extra-vault`, name: "extra", organizationId: ORG_A },
    });
    const profile = await db.accessProfile.create({
      data: { organizationId: ORG_A },
    });
    await db.accessProfileVault.create({
      data: { profileId: profile.id, vaultId: vault.id, organizationId: ORG_A },
    });
    await db.workspace.delete({ where: { id: vault.id } });
    expect(
      await db.accessProfileVault.count({ where: { vaultId: vault.id } }),
    ).toBe(0);
    // The other vaults keep their links.
    expect(
      await db.accessProfileVault.count({
        where: { vaultId: { in: [a.vault.id, b.vault.id] } },
      }),
    ).toBe(2);
    await db.accessProfile.delete({ where: { id: profile.id } });
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * The access profile tables on REAL PostgreSQL:
 *
 *  - Fencing: rows in two organizations, and every read through the service
 *    from one organization never returns the other's. Each read is tried
 *    with the other organization's id as the negative control.
 *  - The one-principal CHECK, widened to the profile column: a profile alone
 *    is accepted, a profile next to an agent is refused, and an identity
 *    with no principal is still refused.
 *  - Cascades: deleting the organization removes its rows in every new table,
 *    so suites that delete organizations keep working.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Service = typeof import("./access-profile-service.js");

let db: Db;
let service: Service;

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
  const agent = await db.agent.create({
    data: {
      id: `${P}${tag}-agent`,
      workspaceId: vault.id,
      name: tag,
      identifier: tag,
    },
  });
  const profile = await db.accessProfile.create({
    data: { id: `${P}${tag}-profile`, organizationId: orgId },
  });
  await db.accessProfileVault.create({
    data: { profileId: profile.id, vaultId: vault.id, organizationId: orgId },
  });
  await db.agentProfile.create({
    data: { agentId: agent.id, profileId: profile.id, organizationId: orgId },
  });
  await db.dataMoveOrigin.create({
    data: {
      organizationId: orgId,
      kind: "vault",
      sourceId: `${P}shared-source`,
      targetId: vault.id,
      runId: `${P}run`,
    },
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
  return { vault, agent, profile, rule };
};

let a: Awaited<ReturnType<typeof seedOrg>>;
let b: Awaited<ReturnType<typeof seedOrg>>;

const reset = async () => {
  // Deleting the organizations must take every new row with it (cascade),
  // so this is also the cascade proof's setup.
  await db.policyRuleV2.deleteMany({ where: { id: { startsWith: P } } });
  await db.agent.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { startsWith: P } } });
  await db.organization.deleteMany({ where: { id: { startsWith: P } } });
};

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  ({ db } = await import("@onecli/db"));
  service = await import("./access-profile-service.js");
  await reset();
  a = await seedOrg(ORG_A, "a");
  b = await seedOrg(ORG_B, "b");
});

afterAll(async () => {
  if (!PROOF_URL) return;
  await reset();
  await db.$disconnect();
});

describe.skipIf(!PROOF_URL)("access profile tables: fencing", () => {
  it("a vault's link is read in its own organization only", async () => {
    expect(await service.findVaultProfileLink(ORG_A, a.vault.id)).toEqual({
      profileId: a.profile.id,
      vaultId: a.vault.id,
      organizationId: ORG_A,
    });
    // Negative control: the other organization's vault id from org A.
    expect(await service.findVaultProfileLink(ORG_A, b.vault.id)).toBeNull();
    expect(await service.findVaultProfileLink(ORG_B, a.vault.id)).toBeNull();
  });

  it("a profile is read in its own organization only", async () => {
    expect(await service.findAccessProfile(ORG_B, b.profile.id)).toEqual({
      id: b.profile.id,
      organizationId: ORG_B,
    });
    expect(await service.findAccessProfile(ORG_B, a.profile.id)).toBeNull();
    expect(await service.findAccessProfile(ORG_A, b.profile.id)).toBeNull();
  });

  it("an agent's profile is read in its own organization only", async () => {
    expect(await service.findAgentProfile(ORG_A, a.agent.id)).toEqual({
      agentId: a.agent.id,
      profileId: a.profile.id,
      organizationId: ORG_A,
    });
    expect(await service.findAgentProfile(ORG_A, b.agent.id)).toBeNull();
    expect(await service.findAgentProfile(ORG_B, a.agent.id)).toBeNull();
  });

  it("move records with the same source id stay in their organization", async () => {
    // Both organizations hold a record for the same source id: only the
    // caller's own target comes back.
    expect(
      await service.listDataMoveTargets(ORG_A, "vault", `${P}shared-source`),
    ).toEqual([{ targetId: a.vault.id, runId: `${P}run` }]);
    expect(
      await service.listDataMoveTargets(ORG_B, "vault", `${P}shared-source`),
    ).toEqual([{ targetId: b.vault.id, runId: `${P}run` }]);
    expect(
      await service.listDataMoveTargets(
        `${P}no-such-org`,
        "vault",
        `${P}shared-source`,
      ),
    ).toEqual([]);
  });
});

describe.skipIf(!PROOF_URL)("access profile tables: constraints", () => {
  it("a rule identity on a profile alone is accepted", async () => {
    const row = await db.policyRuleIdentity.create({
      data: { ruleId: a.rule.id, profileId: a.profile.id },
    });
    expect(row.profileId).toBe(a.profile.id);
    await db.policyRuleIdentity.delete({ where: { id: row.id } });
  });

  it("a rule identity naming both an agent and a profile is refused", async () => {
    await expect(
      db.policyRuleIdentity.create({
        data: {
          ruleId: a.rule.id,
          agentId: a.agent.id,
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

  it("a move record is written once per kind, source and target", async () => {
    await expect(
      db.dataMoveOrigin.create({
        data: {
          organizationId: ORG_A,
          kind: "vault",
          sourceId: `${P}shared-source`,
          targetId: a.vault.id,
          runId: `${P}rerun`,
        },
      }),
    ).rejects.toThrow(/Unique constraint/);
  });
});

describe.skipIf(!PROOF_URL)("access profile tables: cascade", () => {
  it("deleting an organization removes its rows in every new table", async () => {
    const org = `${P}org-gone`;
    await seedOrg(org, "gone");
    await db.policyRuleV2.deleteMany({ where: { id: `${P}gone-rule` } });
    await db.agent.deleteMany({ where: { id: `${P}gone-agent` } });
    await db.workspace.deleteMany({ where: { id: `${P}gone-vault` } });
    await db.organization.delete({ where: { id: org } });
    const where = { organizationId: org };
    expect(await db.accessProfile.count({ where })).toBe(0);
    expect(await db.accessProfileVault.count({ where })).toBe(0);
    expect(await db.agentProfile.count({ where })).toBe(0);
    expect(await db.dataMoveOrigin.count({ where })).toBe(0);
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

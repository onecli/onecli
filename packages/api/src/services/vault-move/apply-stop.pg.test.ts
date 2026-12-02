import { randomUUID } from "node:crypto";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * The apply's own stop, on REAL PostgreSQL: a rule is removed from a
 * workspace only after every new vault it reaches got its copy.
 *
 * The planner never makes a plan that lacks a copy, and the apply plans
 * again under its locks, so a plan changed by hand is turned away before
 * the stop is reached. To reach it, the planner itself is made wrong here:
 * while `planner.dropsCopies` is set it returns its real plan minus the
 * copies of the rules it removes, both for the caller and for the apply.
 */

const planner = vi.hoisted(() => ({ dropsCopies: false }));

vi.mock("./plan", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./plan")>();
  return {
    ...actual,
    planOrganization: (
      input: Parameters<typeof actual.planOrganization>[0],
      options?: Parameters<typeof actual.planOrganization>[1],
    ): ReturnType<typeof actual.planOrganization> => {
      const plan = actual.planOrganization(input, options);
      if (!planner.dropsCopies) return plan;
      return {
        ...plan,
        moves: plan.moves.map((move) => ({
          ...move,
          splits: move.splits.map((split) => ({
            ...split,
            ruleCopies: split.ruleCopies.filter(
              (copy) => !move.movedRuleIds.includes(copy.fromRuleId),
            ),
          })),
        })),
      };
    },
  };
});

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;

const P = "vmstop-";
const ORG = `${P}org`;
const WS = `${P}ws`;
const A1 = `${P}a1`;
const A2 = `${P}a2`;
const SECRET = `${P}secret`;
const OWNER = `${P}owner`;
const RULE_NAME = "only-a2";

const reset = async () => {
  const inOrg = { workspace: { organizationId: ORG } };
  await db.auditLog.deleteMany({
    where: { OR: [{ organizationId: ORG }, { userId: OWNER }] },
  });
  await db.dataMoveOrigin.deleteMany({ where: { organizationId: ORG } });
  await db.policyRuleV2.deleteMany({ where: inOrg });
  await db.agentProfile.deleteMany({ where: { organizationId: ORG } });
  await db.agent.deleteMany({ where: inOrg });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { organizationId: ORG } });
  await db.accessProfile.deleteMany({ where: { organizationId: ORG } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.organization.deleteMany({ where: { id: ORG } });
  await db.user.deleteMany({ where: { id: OWNER } });
};

/** Every row of the organization the move could write. */
const snapshot = async () => {
  const where = { organizationId: ORG };
  const ws = { workspace: { organizationId: ORG } };
  return JSON.stringify({
    rules: await db.policyRuleV2.findMany({
      where: ws,
      include: { identities: true, targets: true },
      orderBy: { id: "asc" },
    }),
    profiles: await db.accessProfile.findMany({
      where,
      orderBy: { id: "asc" },
    }),
    links: await db.accessProfileVault.findMany({
      where,
      orderBy: { vaultId: "asc" },
    }),
    agentProfiles: await db.agentProfile.findMany({
      where,
      orderBy: { agentId: "asc" },
    }),
    agents: await db.agent.findMany({ where: ws, orderBy: { id: "asc" } }),
    secrets: await db.secret.findMany({ where: ws, orderBy: { id: "asc" } }),
    workspaces: await db.workspace.findMany({
      where,
      orderBy: { id: "asc" },
    }),
    records: await db.dataMoveOrigin.findMany({
      where,
      orderBy: { id: "asc" },
    }),
    audit: await db.auditLog.findMany({ where, orderBy: { id: "asc" } }),
  });
};

describe.skipIf(!PROOF_URL)(
  "the vault data move's stop before a rule is removed (real PostgreSQL)",
  () => {
    type Apply = typeof import("./apply");
    type Load = typeof import("./load");
    type Plan = typeof import("./plan");
    let apply: Apply;
    let load: Load;
    let plan: Plan;

    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      ({ db } = await import("@onecli/db"));
      apply = await import("./apply");
      load = await import("./load");
      plan = await import("./plan");
    });

    afterAll(async () => {
      await reset();
      await db.$disconnect();
    });

    beforeEach(async () => {
      planner.dropsCopies = false;
      const providers = await import("../../providers");
      providers.initRuleActionGate({ assertAllowed: async () => {} });
      providers.initPolicyValidator({ validate: async () => {} });
      await reset();
      await db.user.create({
        data: {
          id: OWNER,
          email: `${OWNER}@example.com`,
          externalAuthId: OWNER,
        },
      });
      await db.organization.create({
        data: { id: ORG, name: ORG, slug: ORG },
      });
      await db.organizationMember.create({
        data: {
          organizationId: ORG,
          userId: OWNER,
          userEmail: `${OWNER}@example.com`,
          role: "owner",
        },
      });
      await db.workspace.create({
        data: { id: WS, name: WS, slug: WS, organizationId: ORG },
      });
      for (const [id, day] of [
        [A1, 1],
        [A2, 2],
      ] as const) {
        await db.agent.create({
          data: {
            id,
            workspaceId: WS,
            name: id,
            identifier: id,
            createdAt: new Date(Date.UTC(2026, 0, day)),
          },
        });
      }
      await db.secret.create({
        data: {
          id: SECRET,
          name: SECRET,
          type: "generic",
          hostPattern: "api.vmstop.example",
          scope: "workspace",
          workspaceId: WS,
          encryptedValue: "sealed",
        },
      });
      // A1 may use the secret and A2 may not: two groups, so A2 gets a
      // vault of its own.
      const grants = await import("./old-grants.testing");
      await grants.setSecretGrant(
        { workspaceId: WS, organizationId: ORG },
        A1,
        SECRET,
        null,
      );
      // A rule that names A2 only: the move copies it to A2's vault and
      // removes it from the workspace.
      const logicalId = randomUUID();
      const gen = await db.policyRuleV2.aggregate({
        where: { workspaceId: WS, status: "published" },
        _max: { generation: true },
      });
      for (const status of ["draft", "published"]) {
        await db.policyRuleV2.create({
          data: {
            scope: "workspace",
            workspaceId: WS,
            status,
            generation: status === "draft" ? 0 : (gen._max.generation ?? 1),
            logicalId,
            priority: 0,
            source: "custom",
            name: RULE_NAME,
            action: "block",
            identities: { create: [{ agentId: A2 }] },
            targets: {
              create: [{ kind: "network", hostPattern: "only-a2.example" }],
            },
          },
        });
      }
    });

    const planNow = async () =>
      plan.planOrganization(await load.loadOrganization(db, ORG));

    it("a plan that removes a rule and lacks its copy is refused by the apply, and nothing is written", async () => {
      const draft = await db.policyRuleV2.findFirstOrThrow({
        where: { workspaceId: WS, status: "draft", name: RULE_NAME },
      });
      // The real plan removes the rule and copies it to the new vault.
      const real = await planNow();
      expect(real.refusals).toEqual([]);
      expect(real.moves[0]?.movedRuleIds).toEqual([draft.id]);
      const copiesOf = (p: typeof real) =>
        (p.moves[0]?.splits[0]?.ruleCopies ?? []).filter(
          (copy) => copy.fromRuleId === draft.id,
        );
      expect(copiesOf(real)).toEqual([{ fromRuleId: draft.id, named: true }]);

      planner.dropsCopies = true;
      const wrong = await planNow();
      // Still removed, and no longer copied.
      expect(wrong.moves[0]?.movedRuleIds).toEqual([draft.id]);
      expect(copiesOf(wrong)).toEqual([]);
      const before = await snapshot();
      await expect(
        apply.applyOrganizationPlan(wrong, randomUUID()),
      ).rejects.toThrow("vault-move: a rule would be removed with no copy");
      expect(await snapshot()).toBe(before);

      // With the real plan the same call goes through: the refusal above
      // is the stop and nothing else.
      planner.dropsCopies = false;
      await apply.applyOrganizationPlan(real, randomUUID());
      expect(
        await db.policyRuleV2.count({ where: { id: draft.id } }),
        "the rule left the workspace",
      ).toBe(0);
      expect(
        await db.policyRuleV2.count({
          where: {
            name: RULE_NAME,
            status: "draft",
            workspace: { organizationId: ORG },
            workspaceId: { not: WS },
          },
        }),
        "and its copy is in the new vault",
      ).toBe(1);
    });
  },
);

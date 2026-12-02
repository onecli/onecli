import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * A publish copies the draft into a new generation, on real PostgreSQL.
 * Each published rule must carry exactly its own draft's identities and
 * targets, every column of them, in the draft's order. Another scope is
 * never touched.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Policy = typeof import("./policy-service");

let db: Db;
let policy: Policy;

const P = "pps-";
const ORG = `${P}org`;
const VAULT = `${P}vault`;
const OTHER_VAULT = `${P}vault-2`;
const VAULTS = [VAULT, OTHER_VAULT];
const OWNER = `${P}owner`;
const AGENT = `${P}agent`;
const GROUP = `${P}group`;
const SECRET = `${P}secret`;
const CONNECTION = `${P}connection`;

const reset = async () => {
  await db.policyRuleV2.deleteMany({
    where: { OR: [{ workspaceId: { in: VAULTS } }, { organizationId: ORG }] },
  });
  await db.secret.deleteMany({ where: { id: SECRET } });
  await db.appConnection.deleteMany({ where: { id: CONNECTION } });
  await db.agent.deleteMany({ where: { workspaceId: { in: VAULTS } } });
  await db.group.deleteMany({ where: { id: GROUP } });
  await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
  await db.accessProfile.deleteMany({ where: { organizationId: ORG } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.organization.deleteMany({ where: { id: ORG } });
  await db.user.deleteMany({ where: { id: OWNER } });
};

/** A rule's children without their own ids or the rule's id. */
const shapeOf = (rule: {
  priority: number;
  logicalId: string;
  name: string;
  action: string;
  enabled: boolean;
  requireApproval: boolean;
  rateLimit: number | null;
  conditions: unknown;
  identities: {
    agentId: string | null;
    userId: string | null;
    groupId: string | null;
    profileId: string | null;
  }[];
  targets: Record<string, unknown>[];
}) => ({
  priority: rule.priority,
  logicalId: rule.logicalId,
  name: rule.name,
  action: rule.action,
  enabled: rule.enabled,
  requireApproval: rule.requireApproval,
  rateLimit: rule.rateLimit,
  conditions: rule.conditions,
  identities: rule.identities
    .map((i) => [i.agentId, i.userId, i.groupId, i.profileId].join("|"))
    .sort(),
  targets: rule.targets
    .map((t) => {
      const copy = { ...t };
      delete copy.id;
      delete copy.ruleId;
      return JSON.stringify(copy);
    })
    .sort(),
});

const rulesOf = async (status: "draft" | "published", generation?: number) =>
  db.policyRuleV2.findMany({
    where: {
      scope: "workspace",
      workspaceId: VAULT,
      status,
      ...(generation === undefined ? {} : { generation }),
    },
    include: { identities: true, targets: true },
    orderBy: [{ priority: "asc" }, { logicalId: "asc" }, { id: "asc" }],
  });

describe.skipIf(!PROOF_URL)("publish snapshot (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    ({ db } = await import("@onecli/db"));
    policy = await import("./policy-service");
  });

  afterAll(async () => {
    await reset();
    await db.$disconnect();
  });

  beforeEach(async () => {
    await reset();
    const { vaultAccessProfileCreate } =
      await import("./access-profile-service");
    await db.user.create({
      data: { id: OWNER, email: `${OWNER}@example.com`, externalAuthId: OWNER },
    });
    await db.organization.create({ data: { id: ORG, name: ORG, slug: ORG } });
    for (const id of VAULTS) {
      await db.workspace.create({
        data: {
          id,
          name: id,
          slug: id,
          organizationId: ORG,
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
    }
    await db.agent.create({
      data: {
        id: AGENT,
        name: AGENT,
        identifier: AGENT,
        workspaceId: VAULT,
      },
    });
    await db.group.create({
      data: { id: GROUP, name: GROUP, organizationId: ORG },
    });
    await db.secret.create({
      data: {
        id: SECRET,
        name: SECRET,
        type: "generic",
        hostPattern: "api.pps.example",
        workspaceId: VAULT,
        scope: "workspace",
      },
    });
    await db.appConnection.create({
      data: {
        id: CONNECTION,
        provider: "github",
        workspaceId: VAULT,
        scope: "workspace",
        status: "connected",
      },
    });
  });

  it("copies every rule with exactly its own identities and targets", async () => {
    const profileId = (
      await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: VAULT },
      })
    ).profileId;
    const base = {
      scope: "workspace",
      workspaceId: VAULT,
      status: "draft",
      generation: 0,
    };
    // Two rules share a priority: the order between them must hold.
    await db.policyRuleV2.create({
      data: {
        ...base,
        priority: 1,
        name: "agent and group",
        action: "allow",
        requireApproval: true,
        rateLimit: 5,
        rateLimitWindow: "hour",
        conditions: [{ target: "path", operator: "starts_with", value: "/a" }],
        identities: {
          create: [{ agentId: AGENT }, { groupId: GROUP }, { userId: OWNER }],
        },
        targets: {
          create: [
            { kind: "secret", secretId: SECRET },
            {
              kind: "network",
              hostPattern: "*.pps.example",
              pathPattern: "/v1/*",
              method: "POST",
            },
          ],
        },
      },
    });
    await db.policyRuleV2.create({
      data: {
        ...base,
        priority: 1,
        name: "profile",
        action: "block",
        enabled: false,
        identities: { create: [{ profileId }] },
        targets: {
          create: [
            {
              kind: "connection",
              appConnectionId: CONNECTION,
              appTools: ["repo.read", "repo.write"],
            },
            {
              kind: "app",
              appProvider: "github",
              appConnectionScope: "workspace",
            },
            { kind: "secret", secretScope: "workspace" },
          ],
        },
      },
    });
    await db.policyRuleV2.create({
      data: { ...base, priority: 2, name: "no children", action: "allow" },
    });
    await db.policyRuleV2.create({
      data: {
        scope: "workspace",
        workspaceId: OTHER_VAULT,
        status: "draft",
        generation: 0,
        priority: 1,
        name: "other vault",
        action: "block",
      },
    });

    const result = await policy.publishPolicy({ workspaceId: VAULT }, OWNER);

    const draft = await rulesOf("draft");
    const published = await rulesOf("published", result.generation);
    expect(result.ruleCount).toBe(draft.length);
    expect(published.map(shapeOf)).toEqual(draft.map(shapeOf));
    expect(new Set(published.map((r) => r.id)).size).toBe(published.length);
    for (const rule of published) {
      expect(rule.createdByUserId).toBe(OWNER);
      for (const child of [...rule.identities, ...rule.targets]) {
        expect(child.ruleId).toBe(rule.id);
      }
    }
    expect(
      await db.policyRuleV2.count({
        where: { workspaceId: OTHER_VAULT, status: "published" },
      }),
    ).toBe(0);
  });

  it("publishes an empty draft as its default rule only", async () => {
    const result = await policy.publishPolicy({ workspaceId: VAULT }, OWNER);
    const published = await rulesOf("published", result.generation);
    expect(published.map((r) => r.isDefault)).toEqual(
      published.map(() => true),
    );
    expect(published.map(shapeOf)).toEqual(
      (await rulesOf("draft")).map(shapeOf),
    );
  });

  it("publishes 200 rules as the per-rule copy did", async () => {
    const profileId = (
      await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: VAULT },
      })
    ).profileId;
    for (let i = 0; i < 200; i++) {
      await db.policyRuleV2.create({
        data: {
          scope: "workspace",
          workspaceId: VAULT,
          status: "draft",
          generation: 0,
          // Pairs share a priority, so the tie order is held too.
          priority: Math.floor(i / 2) + 1,
          name: `rule ${i}`,
          action: i % 3 === 0 ? "block" : "allow",
          requireApproval: i % 5 === 0,
          identities: {
            create: [i % 2 === 0 ? { profileId } : { agentId: AGENT }],
          },
          targets: {
            create: [
              i % 2 === 0
                ? { kind: "secret", secretId: SECRET }
                : {
                    kind: "connection",
                    appConnectionId: CONNECTION,
                    appTools: [`tool-${i}`],
                  },
              { kind: "network", hostPattern: `h${i}.pps.example` },
            ],
          },
        },
      });
    }
    const draft = await rulesOf("draft");

    // The copy as it was made before: one nested create per rule.
    const perRuleStart = performance.now();
    await db.$transaction(
      async (tx) => {
        for (const r of draft) {
          await tx.policyRuleV2.create({
            data: {
              scope: "workspace",
              workspaceId: OTHER_VAULT,
              status: "published",
              generation: 1,
              priority: r.priority,
              isDefault: r.isDefault,
              source: r.source,
              logicalId: r.logicalId,
              enabled: r.enabled,
              name: r.name,
              description: r.description,
              action: r.action,
              rateLimit: r.rateLimit,
              rateLimitWindow: r.rateLimitWindow,
              requireApproval: r.requireApproval,
              createdByUserId: OWNER,
              identities: {
                create: r.identities.map((i) => ({
                  agentId: i.agentId,
                  userId: i.userId,
                  groupId: i.groupId,
                  profileId: i.profileId,
                })),
              },
              targets: {
                create: r.targets.map((t) => ({
                  kind: t.kind,
                  appProvider: t.appProvider,
                  appTools: t.appTools,
                  appConnectionScope: t.appConnectionScope,
                  appConnectionId: t.appConnectionId,
                  secretId: t.secretId,
                  secretScope: t.secretScope,
                  hostPattern: t.hostPattern,
                  pathPattern: t.pathPattern,
                  method: t.method,
                })),
              },
            },
          });
        }
      },
      { timeout: 60_000 },
    );
    const perRuleMs = performance.now() - perRuleStart;

    const batchStart = performance.now();
    const result = await policy.publishPolicy({ workspaceId: VAULT }, OWNER);
    const batchMs = performance.now() - batchStart;
    console.log(
      `publish of ${draft.length} rules: per-rule ${perRuleMs.toFixed(0)} ms, batched ${batchMs.toFixed(0)} ms`,
    );

    const reference = await db.policyRuleV2.findMany({
      where: { workspaceId: OTHER_VAULT, status: "published" },
      include: { identities: true, targets: true },
      orderBy: [{ priority: "asc" }, { logicalId: "asc" }, { id: "asc" }],
    });
    const published = await rulesOf("published", result.generation);
    expect(published.filter((r) => !r.isDefault).map(shapeOf)).toEqual(
      reference.map(shapeOf),
    );
    // The draft read after the publish also holds the default rule.
    expect(published.map(shapeOf)).toEqual(
      (await rulesOf("draft")).map(shapeOf),
    );
  });
});

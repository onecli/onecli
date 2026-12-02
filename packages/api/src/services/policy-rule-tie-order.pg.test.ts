import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * The order of rules that share a priority, on REAL PostgreSQL.
 *
 * A publish copies every draft rule into a new row with a new random id. So
 * an order that falls back on the row id can change from one publish to the
 * next, and a draft and its published copy can disagree. The order is
 * priority, then the rule's stable id (`logicalId`, copied onto every
 * published row), then the row id.
 *
 * Six draft rules share one priority here, planted with row ids in the
 * OPPOSITE order to their stable ids. Each read is checked after each of
 * three publishes: the list a screen shows, the rows the API's evaluator is
 * fed, and the gateway's own query. The data move's loader is checked too,
 * on the organization's rules and on a workspace's.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

let db: Db;
let policy: typeof import("./policy-service");
let loaders: typeof import("./policy-simulate/load-rules");
let move: typeof import("./vault-move/load");

const P = "rtie-";
const ORG = `${P}org`;
const OWNER = `${P}owner`;
const WS = `${P}ws`;
const SCOPE = { organizationId: ORG };
const BASE = { scope: "organization", organizationId: ORG } as const;

/** Stable ids in the order every read must give. */
const STABLE = ["a", "b", "c", "d", "e", "f"].map((s) => `${P}stable-${s}`);
const TIED_PRIORITY = 5;

const reset = async () => {
  await db.policyRuleV2.deleteMany({ where: { workspaceId: WS } });
  await db.policyRuleV2.deleteMany({ where: { organizationId: ORG } });
  await db.workspace.deleteMany({ where: { id: WS } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.organization.deleteMany({ where: { id: ORG } });
  await db.auditLog.deleteMany({ where: { userId: OWNER } });
  await db.user.deleteMany({ where: { id: OWNER } });
};

const plantDraft = (
  id: string,
  logicalId: string,
  priority: number,
  action = "allow",
) =>
  db.policyRuleV2.create({
    data: {
      id,
      scope: "organization",
      organizationId: ORG,
      status: "draft",
      generation: 0,
      priority,
      logicalId,
      source: "custom",
      name: logicalId,
      action,
      targets: { create: { kind: "network", hostPattern: "api.example.com" } },
    },
  });

/** The gateway's query for an organization's rules, word for word. */
const gatewayOrder = async () =>
  (
    await db.$queryRaw<{ logical_id: string }[]>`
      SELECT r.logical_id FROM policy_rules r
      WHERE r.organization_id = ${ORG} AND r.scope = 'organization'
        AND r.status = 'published' AND r.enabled = true
        AND r.generation = (
          SELECT max(generation) FROM policy_rules
          WHERE organization_id = ${ORG} AND scope = 'organization'
            AND status = 'published')
      ORDER BY r.priority, r.logical_id, r.id`
  ).map((r) => r.logical_id);

const tied = (logicalIds: string[]) =>
  logicalIds.filter((l) => STABLE.includes(l));

/** The stable ids of a workspace's tied rules, in the order they must be read. */
const WS_STABLE = ["a", "b", "c"].map((s) => `${P}ws-stable-${s}`);

/**
 * Three rules of one priority in the workspace, as a draft and as its
 * published copy, each with row ids in the OPPOSITE order to the stable ids.
 */
const plantWorkspaceTie = async () => {
  const rowIds = ["z", "y", "x"];
  for (const status of ["draft", "published"] as const) {
    for (const [i, logicalId] of WS_STABLE.entries()) {
      await db.policyRuleV2.create({
        data: {
          id: `${P}ws-${status}-row-${rowIds[i]}`,
          scope: "workspace",
          workspaceId: WS,
          status,
          generation: status === "draft" ? 0 : 1,
          priority: TIED_PRIORITY,
          logicalId,
          source: "custom",
          name: logicalId,
          action: "allow",
          targets: {
            create: { kind: "network", hostPattern: "api.example.com" },
          },
        },
      });
    }
  }
};

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  ({ db } = await import("@onecli/db"));
  const { ensureEditionDefaults } = await import("../edition-defaults");
  ensureEditionDefaults();
  policy = await import("./policy-service");
  loaders = await import("./policy-simulate/load-rules");
  move = await import("./vault-move/load");
  await reset();
  await db.user.create({
    data: {
      id: OWNER,
      email: `${OWNER}@example.test`,
      externalAuthId: OWNER,
      name: OWNER,
    },
  });
  await db.organization.create({
    data: {
      id: ORG,
      name: ORG,
      slug: ORG,
      members: {
        create: {
          userId: OWNER,
          userEmail: `${OWNER}@example.test`,
          role: "owner",
        },
      },
    },
  });
  // Row ids run z..u while the stable ids run a..f.
  const rowIds = ["z", "y", "x", "w", "v", "u"].map((s) => `${P}row-${s}`);
  for (const [i, logicalId] of STABLE.entries()) {
    await plantDraft(rowIds[i]!, logicalId, TIED_PRIORITY);
  }
  // A rule of an earlier priority and one of a later priority, whose stable
  // ids would sort the other way: priority still comes first.
  await plantDraft(`${P}row-a`, `${P}zz-first`, 1);
  await plantDraft(`${P}row-b`, `${P}aa-last`, 9);
  // A workspace with no vault link yet, which is what the data move loads.
  await db.workspace.create({
    data: { id: WS, name: WS, organizationId: ORG },
  });
  await plantWorkspaceTie();
});

afterAll(async () => {
  if (!PROOF_URL) return;
  await reset();
  await db.$disconnect();
});

describe.skipIf(!PROOF_URL)("rules that share a priority", () => {
  it("the draft list is in stable id order, not row id order", async () => {
    const draft = await policy.listPolicyRules(SCOPE, "draft");
    expect(draft.map((r) => r.logicalId)).toEqual([
      `${P}zz-first`,
      ...STABLE,
      `${P}aa-last`,
    ]);
  });

  it("every publish gives the same order, in every read", async () => {
    const seenRowIds: string[][] = [];
    for (const publish of [1, 2, 3]) {
      const result = await policy.publishPolicy(SCOPE, OWNER);
      expect(result.generation).toBe(publish);

      const listed = await policy.listPolicyRules(SCOPE, "published");
      const fed = await loaders.loadRulesForSimulation(BASE, "published");
      const gateway = await gatewayOrder();

      const expected = [`${P}zz-first`, ...STABLE, `${P}aa-last`];
      expect(
        listed.map((r) => r.logicalId),
        `the list, publish ${publish}`,
      ).toEqual(expected);
      expect(
        tied(fed.map((r) => r.logicalId)),
        `the evaluator's rows, publish ${publish}`,
      ).toEqual(STABLE);
      expect(tied(gateway), `the gateway's query, publish ${publish}`).toEqual(
        STABLE,
      );
      // The API's loader and the gateway's query agree on the whole set.
      expect(fed.map((r) => r.logicalId)).toEqual(gateway);

      seenRowIds.push(listed.map((r) => r.id));
    }
    // The publishes really did give every rule a new row id each time, so
    // the row id could not have been what held the order.
    expect(new Set(seenRowIds.flat()).size).toBe(seenRowIds.flat().length);
  });

  it("the draft and its published copy agree", async () => {
    const draft = await policy.listPolicyRules(SCOPE, "draft");
    const published = await policy.listPolicyRules(SCOPE, "published");
    expect(published.map((r) => r.logicalId)).toEqual(
      draft.map((r) => r.logicalId),
    );
  });

  it("the data move loads every rule list in the same order", async () => {
    const input = await move.loadOrganization(db, ORG);
    const ids = (rules: { logicalId: string }[]) =>
      rules.map((r) => r.logicalId);

    // The organization's published rules and its draft.
    expect(tied(ids(input.organizationRules))).toEqual(STABLE);
    expect(tied(ids(input.organizationDraft))).toEqual(STABLE);

    // The workspace the move would turn into a vault: draft and published.
    const workspace = input.workspaces.find((w) => w.id === WS);
    expect(workspace).toBeDefined();
    expect(ids(workspace?.draft ?? [])).toEqual(WS_STABLE);
    expect(ids(workspace?.published ?? [])).toEqual(WS_STABLE);

    // The read of a vault's own rules.
    const vault = await move.vaultRules(db, ORG, WS);
    expect(ids(vault.draft)).toEqual(WS_STABLE);
    expect(ids(vault.published)).toEqual(WS_STABLE);
  });
});

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { holdVaultLock } from "../testing/hold-vault-lock.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * "Always allow" on REAL PostgreSQL: the click flips the grant tool the
 * gateway named (ask → allow in the agent's connection grant, draft AND the
 * live published generation), approves the requests, and writes no rule of
 * its own. Whatever it cannot flip, it refuses without writing anything.
 * The gateway is a fetch stub at its door for the api: the pending list and
 * the decide calls.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Service = typeof import("./always-allow-service");
type Grants = typeof import("./grants-service");
type AccessCheckModule = typeof import("../providers/access-check");
type AccessCheck = import("../providers/access-check").AccessCheck;

let db: Db;
let svc: Service;
let grants: Grants;
let accessCheck: AccessCheckModule;
let membershipAccessCheck: AccessCheck;

const P = "aaproof-";
const ORG = `${P}org`;
const WORKSPACE = `${P}ws`;
const AGENT = `${P}agent`;
const USER = `${P}user`;
const CONN = `${P}conn`;
// A sibling workspace of the same org, for the cross-tenant control.
const OTHER_WORKSPACE = `${P}ws-other`;
const OTHER_AGENT = `${P}agent-other`;
const OTHER_CONN = `${P}conn-other`;
// A second connection of the main agent, for the all-or-nothing check.
const SECOND_CONN = `${P}conn-2`;

/** The grant row that asks for `update_record`, as of the last grant write. */
let holder = "";

const pendingRow = (over: Record<string, unknown> = {}) => ({
  id: "ap-1",
  method: "PATCH",
  // As the gateway reports it: the CONNECT authority, port included.
  host: "api.attio.com:443",
  path: "/v2/objects/people/records/4f9c2d1e-8b7a-4c3d-9e2f-1a2b3c4d5e6f",
  app: "attio",
  ruleId: holder,
  grantTool: { connectionId: CONN, toolId: "update_record" },
  agent: { id: AGENT },
  ...over,
});

let pending: unknown[] = [];
const decided: string[] = [];

// The gateway's door for the api: the only way the service reaches it.
const DOOR = "http://gateway.internal.test";
// Built here, 40 characters: no key-shaped literal in the file.
const DOOR_SECRET = "pg-door-".repeat(5);
/** Every call the service made to the gateway, as it was sent. */
const gatewayCalls: { url: string; headers: Headers }[] = [];

const stubGateway = () =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    gatewayCalls.push({ url, headers: new Headers(init?.headers) });
    if (url.includes("/internal/approvals/pending")) {
      return new Response(JSON.stringify({ requests: pending }));
    }
    const m = url.match(/\/internal\/approvals\/([^/]+)\/decision/);
    if (m) {
      decided.push(decodeURIComponent(m[1]!));
      return new Response(JSON.stringify({ success: true }));
    }
    return new Response("{}");
  });

const scope = () => ({ workspaceId: WORKSPACE, organizationId: ORG });

const grantOf = async () =>
  (await grants.getAgentGrants(scope(), AGENT)).connections[0]!;

const publishedNames = async () => {
  const generation =
    (
      await db.policyRuleV2.aggregate({
        where: { workspaceId: WORKSPACE, status: "published" },
        _max: { generation: true },
      })
    )._max.generation ?? -1;
  const rows = await db.policyRuleV2.findMany({
    where: {
      workspaceId: WORKSPACE,
      status: "published",
      generation,
      isDefault: false,
    },
    include: { targets: true },
    orderBy: [{ priority: "asc" }, { id: "asc" }],
  });
  return rows.map((r) => ({
    name: r.name,
    source: r.source,
    asks: r.requireApproval,
    tools: r.targets[0]?.appTools ?? [],
  }));
};

const askingRowFor = async (toolId: string) =>
  db.policyRuleV2.findFirstOrThrow({
    where: {
      workspaceId: WORKSPACE,
      status: "draft",
      requireApproval: true,
      targets: { some: { appTools: { has: toolId } } },
    },
  });

/** A vault: a workspace with its access profile. */
const makeVault = async (id: string) => {
  const { vaultAccessProfileCreate } = await import("./access-profile-service");
  await db.workspace.create({
    data: {
      id,
      name: id,
      organizationId: ORG,
      accessProfile: vaultAccessProfileCreate(ORG),
    },
  });
};

/** An agent on its vault's profile, as every connected agent is. */
const makeVaultAgent = async (id: string, workspaceId: string) => {
  await db.agent.create({
    data: { id, name: id, workspaceId, identifier: `${id}-ident` },
  });
  const link = await db.accessProfileVault.findFirstOrThrow({
    where: { vaultId: workspaceId, organizationId: ORG },
  });
  await db.agentProfile.create({
    data: { agentId: id, profileId: link.profileId, organizationId: ORG },
  });
};

const clearWorkspaces = async () => {
  const workspaceId = { in: [WORKSPACE, OTHER_WORKSPACE] };
  await db.auditLog.deleteMany({ where: { workspaceId } });
  await db.policyRuleV2.deleteMany({ where: { workspaceId } });
  await db.appConnection.deleteMany({
    where: { id: { in: [CONN, OTHER_CONN, SECOND_CONN] } },
  });
  await db.agent.deleteMany({ where: { id: { in: [AGENT, OTHER_AGENT] } } });
  await db.workspace.deleteMany({ where: { id: workspaceId } });
  await db.accessProfile.deleteMany({ where: { organizationId: ORG } });
};

/** A connection of `provider` in `workspaceId`, granted to `agentId` the
 * product-default way (reads allowed, writes ask). */
const grantDefault = async (
  workspaceId: string,
  agentId: string,
  connectionId: string,
  provider: string,
) => {
  await db.appConnection.create({
    data: {
      id: connectionId,
      provider,
      scope: "workspace",
      status: "connected",
      workspaceId,
      label: `${provider} account`,
    },
  });
  await grants.setConnectionGrant(
    { workspaceId, organizationId: ORG },
    agentId,
    connectionId,
    { access: "default" },
    USER,
  );
};

const reset = async () => {
  await clearWorkspaces();
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.organization.deleteMany({ where: { id: ORG } });
  await db.user.deleteMany({ where: { id: USER } });
};

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  process.env.GATEWAY_INTERNAL_URL = DOOR;
  process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
  ({ db } = await import("@onecli/db"));
  // The service asks the access check who may write policy. A bare test
  // process has no build hooks, so it brings a stand-in that reads the
  // membership row, the rule a build with teams applies.
  (await import("../edition-defaults")).ensureEditionDefaults();
  accessCheck = await import("../providers/access-check");
  ({ membershipAccessCheck } =
    await import("../testing/membership-access-check"));
  accessCheck.initAccessCheck(membershipAccessCheck);
  svc = await import("./always-allow-service");
  grants = await import("./grants-service");
  const providers = await import("../providers");
  providers.initRuleActionGate({ assertAllowed: async () => {} });
  providers.initPolicyValidator({ validate: async () => {} });
  await reset();
  await db.user.create({
    data: { id: USER, email: `${USER}@x.test`, externalAuthId: USER },
  });
  await db.organization.create({ data: { id: ORG, name: ORG, slug: ORG } });
  await db.organizationMember.create({
    data: {
      organizationId: ORG,
      userId: USER,
      userEmail: `${USER}@x.test`,
      role: "owner",
    },
  });
});

afterAll(async () => {
  if (!PROOF_URL) return;
  await reset();
  await db.$disconnect();
});

/** Each test starts from an Attio connection granted to the agent with the
 * product default (reads allowed, writes ask). */
beforeEach(async () => {
  if (!PROOF_URL) return;
  vi.restoreAllMocks();
  decided.length = 0;
  await clearWorkspaces();
  await makeVault(WORKSPACE);
  await makeVaultAgent(AGENT, WORKSPACE);
  await grantDefault(WORKSPACE, AGENT, CONN, "attio");
  holder = (await askingRowFor("update_record")).logicalId;
  pending = [pendingRow()];
});

const run = (approvalIds = ["ap-1"]) =>
  svc.alwaysAllowApprovals({
    workspaceId: WORKSPACE,
    organizationId: ORG,
    userId: USER,
    userEmail: `${USER}@x.test`,
    approvalIds,
  });

describe.skipIf(!PROOF_URL)("always allow over real PostgreSQL", () => {
  it("goes through the gateway's door with the api's secret and no key, for the list and every decision", async () => {
    pending = [pendingRow(), pendingRow({ id: "ap-2" })];
    gatewayCalls.length = 0;
    stubGateway();
    const result = await run(["ap-1", "ap-2"]);
    expect(result.decided).toEqual(["ap-1", "ap-2"]);
    // The list, one decision for each request, and the cache flush that
    // follows the grant change.
    expect(
      gatewayCalls.map((call) => new URL(call.url).pathname).sort(),
    ).toEqual(
      [
        "/internal/approvals/pending",
        "/internal/approvals/ap-1/decision",
        "/internal/approvals/ap-2/decision",
        "/internal/cache/invalidate",
      ].sort(),
    );
    for (const call of gatewayCalls) {
      expect(new URL(call.url).origin, call.url).toBe(DOOR);
      expect(call.headers.get("x-gateway-secret"), call.url).toBe(DOOR_SECRET);
      expect(call.headers.get("authorization"), call.url).toBeNull();
    }
  });

  it("moves the tool from 'needs approval' to 'allowed' on the vault, published, then approves", async () => {
    const before = await grantOf();
    expect(before.ask).toContain("update_record");
    expect(before.allow).not.toContain("update_record");

    stubGateway();
    const res = await run();
    expect(res).toEqual({ decided: ["ap-1"], alreadySettled: [], failed: [] });
    expect(decided).toEqual(["ap-1"]);

    const after = await grantOf();
    expect(after.access).toBe("custom");
    expect(after.allow).toContain("update_record");
    expect(after.ask).not.toContain("update_record");
    // Everything else the grant asked for still asks; the catch-alls keep
    // their choices.
    expect(after.ask).toContain("create_record");
    expect(after.ask).toContain("delete_record");
    expect(after.allow).toEqual(
      expect.arrayContaining(before.allow.filter((t) => t !== "update_record")),
    );
    expect(after.otherReads).toBe(before.otherReads);
    expect(after.otherWrites).toBe(before.otherWrites);

    // The live generation is the vault's permission rows and nothing else:
    // no "Always allow:" rule, and the allowing row now names the tool.
    const live = await publishedNames();
    expect(live.every((r) => r.source === "permission")).toBe(true);
    expect(live.some((r) => r.name.startsWith("Always allow:"))).toBe(false);
    expect(live.some((r) => !r.asks && r.tools.includes("update_record"))).toBe(
      true,
    );
    expect(live.some((r) => r.asks && r.tools.includes("update_record"))).toBe(
      false,
    );

    // Audited as the grant change it is (the same service as the dialog's).
    const audit = await db.auditLog.findMany({
      where: { workspaceId: WORKSPACE, service: "grant" },
    });
    expect(audit).toEqual([
      expect.objectContaining({
        action: "update",
        metadata: expect.objectContaining({
          agentId: AGENT,
          connectionId: CONN,
          alwaysAllow: "update_record",
        }),
      }),
    ]);
  });

  it("commits when the vault's lock keeps it waiting past five seconds", async () => {
    // The click publishes the vault's whole draft, so it runs with the
    // vault policy transaction's limits. Another writer holds the vault's
    // lock here, so the click waits inside its own transaction for longer
    // than Prisma's default limit, and still commits.
    stubGateway();
    const lock = await holdVaultLock(db, WORKSPACE, 7_000);
    const res = await run();
    await lock.released;
    expect(res).toEqual({ decided: ["ap-1"], alreadySettled: [], failed: [] });
    const after = await grantOf();
    expect(after.allow).toContain("update_record");
    expect(after.ask).not.toContain("update_record");
  }, 40_000);

  it("several requests on one card: each tool they name is flipped, in one grant write", async () => {
    const deleting = (await askingRowFor("delete_record")).logicalId;
    pending = [
      pendingRow(),
      pendingRow({
        id: "ap-2",
        path: "/v2/objects/people/records/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
      }),
      pendingRow({
        id: "ap-3",
        method: "DELETE",
        ruleId: deleting,
        grantTool: { connectionId: CONN, toolId: "delete_record" },
      }),
    ];
    stubGateway();
    const res = await run(["ap-1", "ap-2", "ap-3"]);
    expect([...res.decided].sort()).toEqual(["ap-1", "ap-2", "ap-3"]);
    const after = await grantOf();
    expect(after.allow).toEqual(
      expect.arrayContaining(["update_record", "delete_record"]),
    );
    expect(after.ask).not.toContain("update_record");
    expect(after.ask).not.toContain("delete_record");
    expect(after.ask).toContain("create_record");
  });

  it("a hold from before the grant changed (the tool no longer asks): refuses, writes nothing", async () => {
    stubGateway();
    await run();
    const flipped = await grantOf();

    // A gateway that held a request under the OLD grant still names the
    // old holder and tool; the grant no longer asks for it.
    pending = [pendingRow({ id: "ap-9" })];
    await expect(run(["ap-9"])).rejects.toMatchObject({
      code: "UNPROCESSABLE",
    });
    expect(decided).toEqual(["ap-1"]);
    expect(await grantOf()).toEqual(flipped);
  });

  it.each([
    [
      "a request no grant tool describes (the catch-all held it)",
      { grantTool: null },
    ],
    ["a request with no holder (the Default Rule held it)", { ruleId: null }],
    [
      "a holder that is not this grant's row",
      { ruleId: "some-custom-rule-logical-id" },
    ],
    [
      "a tool the holder does not ask for",
      { grantTool: { connectionId: CONN, toolId: "list_records" } },
    ],
    [
      "a tool on another connection",
      { grantTool: { connectionId: "other-conn", toolId: "update_record" } },
    ],
    [
      "a send",
      {
        method: "POST",
        path: "/v2/notes/1/send",
        grantTool: { connectionId: CONN, toolId: "update_record" },
      },
    ],
    ["a titled send", { summary: { action: "Send contract to Alex" } }],
  ])("refuses %s, writing nothing and deciding nothing", async (_l, over) => {
    const before = await grantOf();
    const liveBefore = await publishedNames();
    pending = [pendingRow(over)];
    stubGateway();
    await expect(run()).rejects.toMatchObject({ code: "UNPROCESSABLE" });
    expect(decided).toEqual([]);
    expect(await grantOf()).toEqual(before);
    expect(await publishedNames()).toEqual(liveBefore);
  });

  it("refuses ids that are not pending (404) and users who can't write policy (403)", async () => {
    pending = [];
    stubGateway();
    await expect(run()).rejects.toMatchObject({ code: "NOT_FOUND" });

    pending = [pendingRow()];
    const before = await grantOf();
    await db.organizationMember.update({
      where: { organizationId_userId: { organizationId: ORG, userId: USER } },
      data: { status: "suspended" },
    });
    try {
      await expect(run()).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(decided).toEqual([]);
      expect(await grantOf()).toEqual(before);
    } finally {
      await db.organizationMember.update({
        where: {
          organizationId_userId: { organizationId: ORG, userId: USER },
        },
        data: { status: "active" },
      });
    }
  });

  it("a plain member: refused where the access check reads roles, allowed by the default check", async () => {
    // Both answers of the admin gate, in both lanes. MUTATION-PROOF: any
    // role passing fails the first arm, and a gate that reads the membership
    // row itself instead of asking the access check fails the second.
    pending = [pendingRow()];
    stubGateway();
    const before = await grantOf();
    await db.organizationMember.update({
      where: { organizationId_userId: { organizationId: ORG, userId: USER } },
      data: { role: "member" },
    });
    try {
      await expect(run()).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(decided).toEqual([]);
      expect(await grantOf()).toEqual(before);

      // A build with no check of its own: an active member is the owner.
      accessCheck.initAccessCheck(accessCheck.ownerOfOwnOrganization);
      expect((await run()).decided).toEqual(["ap-1"]);
      expect((await grantOf()).allow).toContain("update_record");
    } finally {
      accessCheck.initAccessCheck(membershipAccessCheck);
      await db.organizationMember.update({
        where: {
          organizationId_userId: { organizationId: ORG, userId: USER },
        },
        data: { role: "owner" },
      });
    }
  });

  it("refuses a holder from ANOTHER workspace's grant (cross-tenant control), touching neither grant", async () => {
    // A real asking grant row in a sibling workspace of the same org: its
    // logical id must resolve to nothing here, whatever the pending row says.
    await makeVault(OTHER_WORKSPACE);
    await makeVaultAgent(OTHER_AGENT, OTHER_WORKSPACE);
    await grantDefault(OTHER_WORKSPACE, OTHER_AGENT, OTHER_CONN, "attio");
    const foreign = await db.policyRuleV2.findFirstOrThrow({
      where: {
        workspaceId: OTHER_WORKSPACE,
        status: "draft",
        requireApproval: true,
        targets: { some: { appTools: { has: "update_record" } } },
      },
    });
    pending = [
      pendingRow({
        ruleId: foreign.logicalId,
        agent: { id: OTHER_AGENT },
        grantTool: { connectionId: OTHER_CONN, toolId: "update_record" },
      }),
    ];
    const before = await grantOf();
    stubGateway();
    await expect(run()).rejects.toMatchObject({ code: "UNPROCESSABLE" });
    expect(decided).toEqual([]);
    expect(await grantOf()).toEqual(before);
    const theirs = (
      await grants.getAgentGrants(
        { workspaceId: OTHER_WORKSPACE, organizationId: ORG },
        OTHER_AGENT,
      )
    ).connections[0]!;
    expect(theirs.ask).toContain("update_record");
  });

  it("a card over two connections changes neither when one of the grants moved since the hold", async () => {
    await grantDefault(WORKSPACE, AGENT, SECOND_CONN, "attio");
    const secondHolder = await db.policyRuleV2.findFirstOrThrow({
      where: {
        workspaceId: WORKSPACE,
        status: "draft",
        requireApproval: true,
        targets: {
          some: {
            appConnectionId: SECOND_CONN,
            appTools: { has: "update_record" },
          },
        },
      },
    });
    // The first connection's grant changes under the hold (a dialog save
    // rewrites its stack, so the held logical id no longer resolves). The
    // whole click is refused BEFORE any grant is written: the second
    // connection's tool still asks. MUTATION-PROOF: writing each grant whose
    // holder checks out and refusing at the end flips the second one.
    holder = (await askingRowFor("update_record")).logicalId;
    pending = [
      pendingRow({ ruleId: holder }),
      pendingRow({
        id: "ap-2",
        ruleId: secondHolder.logicalId,
        grantTool: { connectionId: SECOND_CONN, toolId: "update_record" },
      }),
    ];
    await grants.setConnectionGrant(
      scope(),
      AGENT,
      CONN,
      { access: "full" },
      USER,
    );
    stubGateway();
    await expect(run(["ap-1", "ap-2"])).rejects.toMatchObject({
      code: "UNPROCESSABLE",
    });
    expect(decided).toEqual([]);
    const second = (
      await grants.getAgentGrants(scope(), AGENT)
    ).connections.find((c) => c.connectionId === SECOND_CONN)!;
    expect(second.ask).toContain("update_record");
  });

  it("refuses a tool that itself reaches someone, though this request's path does not say so", async () => {
    // PagerDuty's "Send status update": the path names no send, the tool
    // does. Allowing the tool lets every future status update (emailed to
    // the incident's subscribers) through without a look. MUTATION-PROOF:
    // judging the request alone flips it.
    pending = [
      pendingRow({
        method: "POST",
        host: "api.pagerduty.com:443",
        path: "/incidents/PT4KHLK/status_updates",
        app: "pagerduty",
        summary: null,
        grantTool: { connectionId: CONN, toolId: "send_status_update" },
      }),
    ];
    const before = await grantOf();
    stubGateway();
    await expect(run()).rejects.toMatchObject({
      code: "UNPROCESSABLE",
      message: expect.stringContaining("reaches another person"),
    });
    expect(decided).toEqual([]);
    expect(await grantOf()).toEqual(before);
  });

  it("fails closed when the audit row cannot be written", async () => {
    // A real write failure inside the transaction: a trigger that rejects
    // this suite's grant audit rows.
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION aaproof_reject_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.vault_id = '${WORKSPACE}' AND NEW.service = 'grant' THEN
          RAISE EXCEPTION 'aaproof: audit write rejected';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(
      `CREATE TRIGGER aaproof_reject_audit BEFORE INSERT ON audit_logs
       FOR EACH ROW EXECUTE FUNCTION aaproof_reject_audit()`,
    );
    try {
      const before = await grantOf();
      stubGateway();
      await expect(run()).rejects.toThrow();
      expect(decided).toEqual([]);
      expect(await grantOf()).toEqual(before);

      // Control: the same flip under best-effort withAudit commits even
      // though its row is rejected, which is what the move prevents.
      const { withAudit } = await import("./audit-service");
      await withAudit(
        () =>
          grants.setConnectionGrant(
            scope(),
            AGENT,
            CONN,
            {
              access: "custom",
              allow: [...before.allow, "update_record"],
              ask: before.ask.filter((t) => t !== "update_record"),
              otherReads: before.otherReads,
              otherWrites: before.otherWrites,
            },
            USER,
          ),
        () => ({
          workspaceId: WORKSPACE,
          userId: USER,
          userEmail: `${USER}@x.test`,
          action: "update",
          service: "grant",
        }),
      );
      expect((await grantOf()).allow).toContain("update_record");
    } finally {
      await db.$executeRawUnsafe(
        "DROP TRIGGER IF EXISTS aaproof_reject_audit ON audit_logs",
      );
      await db.$executeRawUnsafe(
        "DROP FUNCTION IF EXISTS aaproof_reject_audit()",
      );
    }
  });
});

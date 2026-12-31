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
import {
  backendPid,
  deferred,
  proofDatabaseUrl,
  waitForBlockedBy,
} from "../testing/pg-proof.js";

/**
 * "Always allow" on REAL PostgreSQL: the click flips the tool the gateway
 * named (ask to allow in the vault's permissions for the service, draft AND
 * the live published generation), approves the requests, and writes no rule
 * of its own. Whatever it cannot flip, it refuses without writing anything.
 * The gateway is a fetch stub at its door for the api: the pending list and
 * the decide calls.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Service = typeof import("./always-allow-service");
type Permissions = typeof import("./permission-service");
type AccessCheckModule = typeof import("../providers/access-check");
type AccessCheck = import("../providers/access-check").AccessCheck;

let db: Db;
let svc: Service;
let perm: Permissions;
let accessCheck: AccessCheckModule;
let membershipAccessCheck: AccessCheck;

const P = "aaproof-";
const ORG = `${P}org`;
const WORKSPACE = `${P}ws`;
const SESSION = `${P}session`;
const USER = `${P}user`;
const CONN = `${P}conn`;
// A sibling workspace of the same org, for the cross-tenant control.
const OTHER_WORKSPACE = `${P}ws-other`;
const OTHER_SESSION = `${P}session-other`;
const OTHER_CONN = `${P}conn-other`;
// Another organization, with a vault, a session and a connection of its
// own, for the cross-tenant control.
const FOREIGN_ORG = `${P}org-foreign`;
const FOREIGN_WORKSPACE = `${P}ws-foreign`;
const FOREIGN_SESSION = `${P}session-foreign`;
const FOREIGN_CONN = `${P}conn-foreign`;
// A second connection of the main vault, for the all-or-nothing check.
const SECOND_CONN = `${P}conn-2`;

/** The permission row that asks for `update_record`, as of the last write. */
let holder = "";

const pendingRow = (over: Record<string, unknown> = {}) => ({
  id: "ap-1",
  method: "PATCH",
  // As the gateway reports it: the CONNECT authority, port included.
  host: "api.attio.com:443",
  path: "/v2/objects/people/records/4f9c2d1e-8b7a-4c3d-9e2f-1a2b3c4d5e6f",
  app: "attio",
  ruleId: holder,
  alwaysAllowTool: { serviceId: CONN, toolId: "update_record" },
  session: { id: SESSION },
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

/** The vault's permissions for one Attio connection: its own level and
 * the tools at each level. */
const permissionsOf = async (
  workspaceId = WORKSPACE,
  connectionId = CONN,
  organizationId = ORG,
) => {
  const read = perm.servicePermissionsFrom(
    { table: "connection", id: connectionId, provider: "attio" },
    await perm.loadVaultPermissionRules(organizationId, workspaceId),
  );
  const at = (level: string) =>
    read.tools.filter((t) => t.level === level).map((t) => t.tool);
  return {
    service: read.service,
    allow: at("allow"),
    ask: at("ask"),
    never: at("never"),
  };
};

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
const makeVault = async (id: string, organizationId = ORG) => {
  const { vaultAccessProfileCreate } = await import("./access-profile-service");
  await db.workspace.create({
    data: {
      id,
      name: id,
      organizationId,
      accessProfile: vaultAccessProfileCreate(organizationId),
    },
  });
};

/** An agent session on a vault. */
const makeSession = async (
  id: string,
  workspaceId: string,
  organizationId = ORG,
) => {
  await db.agentSession.create({
    data: {
      id,
      organizationId,
      vaultId: workspaceId,
      name: id,
      tokenId: id.slice(-12).padStart(12, "0"),
      secretHash: `${id}-hash`,
      startedVia: "dashboard",
      // A held call waits only while its session works, so it has a
      // starter who can use the vault.
      startedByUserId: USER,
    },
  });
};

/** A second app account of the vault, with no permission set, that the
 * session has. */
const sessionAlsoHas = async (connectionId: string) => {
  await db.appConnection.create({
    data: {
      id: connectionId,
      provider: "attio",
      scope: "workspace",
      status: "connected",
      workspaceId: WORKSPACE,
      label: "second attio account",
    },
  });
  await db.agentSessionAccess.create({
    data: {
      organizationId: ORG,
      sessionId: SESSION,
      appConnectionId: connectionId,
    },
  });
};

const clearWorkspaces = async () => {
  const workspaceId = { in: [WORKSPACE, OTHER_WORKSPACE, FOREIGN_WORKSPACE] };
  await db.auditLog.deleteMany({ where: { workspaceId } });
  await db.policyRuleV2.deleteMany({ where: { workspaceId } });
  await db.appConnection.deleteMany({
    where: { id: { in: [CONN, OTHER_CONN, SECOND_CONN, FOREIGN_CONN] } },
  });
  await db.agentSession.deleteMany({
    where: { id: { in: [SESSION, OTHER_SESSION, FOREIGN_SESSION] } },
  });
  await db.workspace.deleteMany({ where: { id: workspaceId } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: [ORG, FOREIGN_ORG] } },
  });
};

/** A connection of `provider` in `workspaceId`, with the vault's
 * permissions set to reads allowed and writes ask. */
const allowReadsAskWrites = async (
  workspaceId: string,
  connectionId: string,
  provider: string,
  organizationId = ORG,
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
  // The vault's sessions have the app: a held call waits only while its
  // session has the service it uses.
  const sessions = await db.agentSession.findMany({
    where: { vaultId: workspaceId },
    select: { id: true },
  });
  await db.agentSessionAccess.createMany({
    data: sessions.map((session) => ({
      organizationId,
      sessionId: session.id,
      appConnectionId: connectionId,
    })),
  });
  const writes = [...perm.toolClassesOf(provider)]
    .filter(([, toolClass]) => toolClass === "write")
    .map(([tool]) => ({ tool, level: "ask" as const }));
  await perm.withVaultPolicyTx(workspaceId, USER, (tx) =>
    perm.writeServicePermissionsInTx(
      tx,
      organizationId,
      workspaceId,
      { table: "connection", id: connectionId, provider },
      { service: "allow", tools: writes },
      USER,
    ),
  );
};

/** Replaces the vault's permissions for a connection with "allow" alone,
 * as a save in the dashboard does. */
const allowEverything = async (workspaceId: string, connectionId: string) => {
  const service = {
    table: "connection" as const,
    id: connectionId,
    provider: "attio",
  };
  await perm.withVaultPolicyTx(workspaceId, USER, async (tx) => {
    await perm.deleteServicePermissionsInTx(tx, workspaceId, service);
    await perm.writeServicePermissionsInTx(
      tx,
      ORG,
      workspaceId,
      service,
      { service: "allow", tools: [] },
      USER,
    );
  });
};

const reset = async () => {
  await clearWorkspaces();
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: [ORG, FOREIGN_ORG] } },
  });
  await db.organization.deleteMany({
    where: { id: { in: [ORG, FOREIGN_ORG] } },
  });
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
  perm = await import("./permission-service");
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

/** Each test starts from an Attio connection on the vault with reads
 * allowed and writes ask, and one agent session on the vault. */
beforeEach(async () => {
  if (!PROOF_URL) return;
  vi.restoreAllMocks();
  decided.length = 0;
  await clearWorkspaces();
  await makeVault(WORKSPACE);
  await makeSession(SESSION, WORKSPACE);
  await allowReadsAskWrites(WORKSPACE, CONN, "attio");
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
    // follows the permission change.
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

  it("is not offered for a request the gateway could not keep: nothing is changed, and nothing is decided", async () => {
    pending = [
      pendingRow({
        kept: true,
        command: "attio records update",
        commandOnly: true,
      }),
      pendingRow({ id: "ap-2", kept: true, command: "attio records update" }),
    ];
    stubGateway();
    // Its words name the answers this request has: it cannot be allowed once.
    await expect(run(["ap-1", "ap-2"])).rejects.toMatchObject({
      code: "UNPROCESSABLE",
      message:
        "Always allow isn't offered for this request. Approve the command, or deny it.",
    });
    expect(decided).toEqual([]);
    expect((await permissionsOf()).ask).toContain("update_record");
  });

  it("moves the tool from 'needs approval' to 'allowed' on the vault, published, then approves", async () => {
    const before = await permissionsOf();
    expect(before.ask).toContain("update_record");
    expect(before.allow).not.toContain("update_record");

    stubGateway();
    const res = await run();
    expect(res).toEqual({ decided: ["ap-1"], alreadySettled: [], failed: [] });
    expect(decided).toEqual(["ap-1"]);

    const after = await permissionsOf();
    expect(after.allow).toContain("update_record");
    expect(after.ask).not.toContain("update_record");
    // Everything else that asked still asks, and the service keeps its
    // own level.
    expect(after.ask).toContain("create_record");
    expect(after.ask).toContain("delete_record");
    expect(after.allow).toEqual(
      expect.arrayContaining(before.allow.filter((t) => t !== "update_record")),
    );
    expect(after.service).toBe(before.service);
    expect(after.never).toEqual(before.never);

    // The live generation is the vault's permission rows and nothing else:
    // no "Always allow:" rule, no row asks for the tool, and the service's
    // own allowing row (it names no tool) now covers it.
    const live = await publishedNames();
    expect(live.every((r) => r.source === "permission")).toBe(true);
    expect(live.some((r) => r.name.startsWith("Always allow:"))).toBe(false);
    expect(live.filter((r) => !r.asks && r.tools.length === 0)).toHaveLength(1);
    expect(live.some((r) => r.asks && r.tools.includes("update_record"))).toBe(
      false,
    );

    // Audited as the permission change it is.
    const audit = await db.auditLog.findMany({
      where: { workspaceId: WORKSPACE, resource: "policy" },
    });
    expect(audit).toEqual([
      expect.objectContaining({
        action: "update",
        metadata: expect.objectContaining({
          serviceId: CONN,
          alwaysAllow: "update_record",
          approvalIds: "ap-1",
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
    const after = await permissionsOf();
    expect(after.allow).toContain("update_record");
    expect(after.ask).not.toContain("update_record");
  }, 40_000);

  /**
   * Another writer on the vault: takes the vault's lock, lets the click
   * start, waits until the click is parked on that lock, then saves
   * `tools` for the connection and commits. So the click's write always
   * lands after the save, and the case never passes on timing.
   */
  const saveWhileTheClickWaits = async <T>(
    tools: { tool: string; level: "allow" | "ask" | "never" }[],
    click: () => Promise<T>,
  ): Promise<PromiseSettledResult<T>> => {
    const service = {
      table: "connection" as const,
      id: CONN,
      provider: "attio",
    };
    const held = deferred();
    const mayWrite = deferred();
    let pid = 0;
    const saved = perm.withVaultPolicyTx(WORKSPACE, USER, async (tx) => {
      pid = await backendPid(tx);
      held.release();
      await mayWrite.promise;
      await perm.deleteServicePermissionsInTx(tx, WORKSPACE, service);
      await perm.writeServicePermissionsInTx(
        tx,
        ORG,
        WORKSPACE,
        service,
        { service: "allow", tools },
        USER,
      );
    });
    await held.promise;
    const clicked = Promise.allSettled([click()]);
    try {
      await waitForBlockedBy(db, pid);
    } finally {
      mayWrite.release();
      await saved;
    }
    return (await clicked)[0];
  };

  it("keeps a Never that another person saved on another tool while the click waited", async () => {
    // The click replaces every permission row of the service. It must work
    // them out from what is stored when its write lands, not from a read
    // made before it had the vault's lock.
    stubGateway();
    const res = await saveWhileTheClickWaits(
      [
        { tool: "update_record", level: "ask" },
        { tool: "create_record", level: "ask" },
        { tool: "delete_record", level: "never" },
      ],
      run,
    );
    expect(res).toEqual({
      status: "fulfilled",
      value: { decided: ["ap-1"], alreadySettled: [], failed: [] },
    });
    const after = await permissionsOf();
    expect(after.never).toEqual(["delete_record"]);
    expect(after.allow).toContain("update_record");
    expect(after.ask).toContain("create_record");
  }, 40_000);

  it("refuses when the tool itself was set to Never while the click waited, and decides nothing", async () => {
    stubGateway();
    const res = await saveWhileTheClickWaits(
      [
        { tool: "update_record", level: "never" },
        { tool: "create_record", level: "ask" },
        { tool: "delete_record", level: "ask" },
      ],
      run,
    );
    expect(res.status).toBe("rejected");
    expect(decided).toEqual([]);
    expect((await permissionsOf()).never).toEqual(["update_record"]);
  }, 40_000);

  it("several requests on one card: each tool they name is flipped, in one permission write", async () => {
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
        alwaysAllowTool: { serviceId: CONN, toolId: "delete_record" },
      }),
    ];
    stubGateway();
    const res = await run(["ap-1", "ap-2", "ap-3"]);
    expect([...res.decided].sort()).toEqual(["ap-1", "ap-2", "ap-3"]);
    const after = await permissionsOf();
    expect(after.allow).toEqual(
      expect.arrayContaining(["update_record", "delete_record"]),
    );
    expect(after.ask).not.toContain("update_record");
    expect(after.ask).not.toContain("delete_record");
    expect(after.ask).toContain("create_record");
  });

  it("a hold from before the permissions changed (the tool no longer asks): refuses, writes nothing", async () => {
    stubGateway();
    await run();
    const flipped = await permissionsOf();

    // A gateway that held a request under the OLD permissions still names
    // the old holder and tool. The vault no longer asks for it.
    pending = [pendingRow({ id: "ap-9" })];
    await expect(run(["ap-9"])).rejects.toMatchObject({
      code: "UNPROCESSABLE",
    });
    expect(decided).toEqual(["ap-1"]);
    expect(await permissionsOf()).toEqual(flipped);
  });

  it.each([
    [
      "a request no tool describes (the service's own level held it)",
      { alwaysAllowTool: null },
    ],
    ["a request with no holder (the Default Rule held it)", { ruleId: null }],
    [
      "a holder that is not this vault's permission row",
      { ruleId: "some-custom-rule-logical-id" },
    ],
    [
      "a tool the holder does not ask for",
      { alwaysAllowTool: { serviceId: CONN, toolId: "list_records" } },
    ],
    [
      // The session has that connection too, so it is the holder's own
      // connection that refuses it, not the missing service.
      "a tool on another connection",
      {
        alwaysAllowTool: { serviceId: SECOND_CONN, toolId: "update_record" },
      },
      () => sessionAlsoHas(SECOND_CONN),
    ],
    [
      "a send",
      {
        method: "POST",
        path: "/v2/notes/1/send",
        alwaysAllowTool: { serviceId: CONN, toolId: "update_record" },
      },
    ],
    ["a titled send", { summary: { action: "Send contract to Alex" } }],
  ] as [string, Record<string, unknown>, (() => Promise<void>)?][])(
    "refuses %s, writing nothing and deciding nothing",
    async (_l, over, setUp) => {
      await setUp?.();
      const before = await permissionsOf();
      const liveBefore = await publishedNames();
      pending = [pendingRow(over)];
      stubGateway();
      await expect(run()).rejects.toMatchObject({ code: "UNPROCESSABLE" });
      expect(decided).toEqual([]);
      expect(await permissionsOf()).toEqual(before);
      expect(await publishedNames()).toEqual(liveBefore);
    },
  );

  it.each([
    [
      "a connection its session does not have",
      { alwaysAllowTool: { serviceId: "other-conn", toolId: "update_record" } },
      "This agent session no longer has this service, so its held call was dropped.",
    ],
    [
      "a session that is not on this vault",
      { session: { id: `${P}no-such-session` } },
      "This agent session is over, so its held call was dropped.",
    ],
  ])(
    "a held call that names %s is 409 before anything is read of its permission",
    async (_l, over, message) => {
      const before = await permissionsOf();
      const liveBefore = await publishedNames();
      pending = [pendingRow(over)];
      stubGateway();
      await expect(run()).rejects.toMatchObject({ code: "CONFLICT", message });
      expect(decided).toEqual([]);
      expect(await permissionsOf()).toEqual(before);
      expect(await publishedNames()).toEqual(liveBefore);
    },
  );

  it("a session that ended since the hold: 409, the permission is not changed and nothing is decided", async () => {
    const before = await permissionsOf();
    await db.agentSession.update({
      where: { id: SESSION },
      data: { endedAt: new Date() },
    });
    stubGateway();
    await expect(run()).rejects.toMatchObject({
      code: "CONFLICT",
      message: "This agent session is over, so its held call was dropped.",
    });
    expect(decided).toEqual([]);
    expect(await permissionsOf()).toEqual(before);
  });

  it("refuses ids that are not pending (404) and users who can't write policy (403)", async () => {
    pending = [];
    stubGateway();
    await expect(run()).rejects.toMatchObject({ code: "NOT_FOUND" });

    pending = [pendingRow()];
    const before = await permissionsOf();
    await db.organizationMember.update({
      where: { organizationId_userId: { organizationId: ORG, userId: USER } },
      data: { status: "suspended" },
    });
    try {
      await expect(run()).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(decided).toEqual([]);
      expect(await permissionsOf()).toEqual(before);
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
    const before = await permissionsOf();
    await db.organizationMember.update({
      where: { organizationId_userId: { organizationId: ORG, userId: USER } },
      data: { role: "member" },
    });
    try {
      await expect(run()).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(decided).toEqual([]);
      expect(await permissionsOf()).toEqual(before);

      // A build with no check of its own: an active member is the owner.
      accessCheck.initAccessCheck(accessCheck.ownerOfOwnOrganization);
      expect((await run()).decided).toEqual(["ap-1"]);
      expect((await permissionsOf()).allow).toContain("update_record");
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

  it("refuses a holder from ANOTHER vault's permissions (a sibling vault of the same organization), touching neither vault", async () => {
    // A real asking permission row in a sibling vault of the same org: its
    // logical id must resolve to nothing here, whatever the pending row says.
    await makeVault(OTHER_WORKSPACE);
    await makeSession(OTHER_SESSION, OTHER_WORKSPACE);
    await allowReadsAskWrites(OTHER_WORKSPACE, OTHER_CONN, "attio");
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
        session: { id: OTHER_SESSION },
        alwaysAllowTool: { serviceId: OTHER_CONN, toolId: "update_record" },
      }),
    ];
    const before = await permissionsOf();
    stubGateway();
    // The row names the sibling vault's session, which is not on this
    // vault: refused as a call no session here made.
    await expect(run()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(decided).toEqual([]);
    expect(await permissionsOf()).toEqual(before);

    // And with this vault's own session and connection named, the holder
    // from the sibling vault still resolves to nothing here.
    pending = [pendingRow({ ruleId: foreign.logicalId })];
    await expect(run()).rejects.toMatchObject({ code: "UNPROCESSABLE" });
    expect(decided).toEqual([]);
    expect(await permissionsOf()).toEqual(before);
    const theirs = await permissionsOf(OTHER_WORKSPACE, OTHER_CONN);
    expect(theirs.ask).toContain("update_record");
  });

  it("refuses a holder, a session and a vault of ANOTHER ORGANIZATION (cross-tenant control), touching neither", async () => {
    // A whole second tenant: its own vault, session, connection and a real
    // asking permission row.
    await db.organization.create({
      data: { id: FOREIGN_ORG, name: FOREIGN_ORG, slug: FOREIGN_ORG },
    });
    await makeVault(FOREIGN_WORKSPACE, FOREIGN_ORG);
    await makeSession(FOREIGN_SESSION, FOREIGN_WORKSPACE, FOREIGN_ORG);
    await allowReadsAskWrites(
      FOREIGN_WORKSPACE,
      FOREIGN_CONN,
      "attio",
      FOREIGN_ORG,
    );
    const foreign = await db.policyRuleV2.findFirstOrThrow({
      where: {
        workspaceId: FOREIGN_WORKSPACE,
        status: "draft",
        requireApproval: true,
        targets: { some: { appTools: { has: "update_record" } } },
      },
    });
    const theirRow = pendingRow({
      ruleId: foreign.logicalId,
      session: { id: FOREIGN_SESSION },
      alwaysAllowTool: { serviceId: FOREIGN_CONN, toolId: "update_record" },
    });
    const before = await permissionsOf();
    const theirsBefore = await permissionsOf(
      FOREIGN_WORKSPACE,
      FOREIGN_CONN,
      FOREIGN_ORG,
    );
    expect(theirsBefore.ask).toContain("update_record");
    stubGateway();
    const untouched = async () => {
      expect(decided).toEqual([]);
      expect(await permissionsOf()).toEqual(before);
      expect(
        await permissionsOf(FOREIGN_WORKSPACE, FOREIGN_CONN, FOREIGN_ORG),
      ).toEqual(theirsBefore);
    };

    // 1. On this vault, a row that names the other tenant's session: a
    // call no session here made.
    pending = [theirRow];
    await expect(run()).rejects.toMatchObject({ code: "CONFLICT" });
    await untouched();

    // 2. On this vault, with this vault's own session and connection, the
    // other tenant's holder resolves to nothing here.
    pending = [pendingRow({ ruleId: foreign.logicalId })];
    await expect(run()).rejects.toMatchObject({ code: "UNPROCESSABLE" });
    await untouched();

    // 3. The other tenant's VAULT named beside this organization, with a
    // row where everything else matches that vault: only the organization
    // differs. This organization's owner flips nothing there: the held
    // call's session is looked up in the caller's organization, and is not
    // found in it.
    // That lookup runs first. Step 4 gets past it.
    pending = [theirRow];
    await expect(
      svc.alwaysAllowApprovals({
        workspaceId: FOREIGN_WORKSPACE,
        organizationId: ORG,
        userId: USER,
        userEmail: `${USER}@x.test`,
        approvalIds: ["ap-1"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await untouched();

    // 4. The same call with the held-call check stood in for, so the
    // service's OWN two reads are what refuse: the vault's access record
    // and the held sessions, each read in the caller's organization. The
    // holder is found (it is that vault's real row), so nothing else
    // refuses. With the organization taken out of BOTH reads this step
    // goes red (run and seen: a later check then refuses, with another
    // code). Taking it out of one alone changes
    // nothing: the other read still finds no row, and no row can make one
    // pass alone (the fences say which database key forbids it).
    const standing = await import("./held-call-standing");
    const stoodIn = vi
      .spyOn(standing, "assertHeldCallsStand")
      .mockResolvedValue(undefined);
    try {
      pending = [theirRow];
      await expect(
        svc.alwaysAllowApprovals({
          workspaceId: FOREIGN_WORKSPACE,
          organizationId: ORG,
          userId: USER,
          userEmail: `${USER}@x.test`,
          approvalIds: ["ap-1"],
        }),
      ).rejects.toMatchObject({ code: "UNPROCESSABLE" });
      expect(stoodIn).toHaveBeenCalledTimes(1);
      await untouched();
    } finally {
      stoodIn.mockRestore();
    }
  });

  it("a card over two connections changes neither when one's permissions moved since the hold", async () => {
    await allowReadsAskWrites(WORKSPACE, SECOND_CONN, "attio");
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
    // The first connection's permissions change under the hold (a save
    // rewrites its rows, so the held logical id no longer resolves). The
    // whole click is refused BEFORE anything is written: the second
    // connection's tool still asks. MUTATION-PROOF: writing each service
    // whose holder checks out and refusing at the end flips the second one.
    holder = (await askingRowFor("update_record")).logicalId;
    pending = [
      pendingRow({ ruleId: holder }),
      pendingRow({
        id: "ap-2",
        ruleId: secondHolder.logicalId,
        alwaysAllowTool: { serviceId: SECOND_CONN, toolId: "update_record" },
      }),
    ];
    await allowEverything(WORKSPACE, CONN);
    stubGateway();
    await expect(run(["ap-1", "ap-2"])).rejects.toMatchObject({
      code: "UNPROCESSABLE",
    });
    expect(decided).toEqual([]);
    const second = await permissionsOf(WORKSPACE, SECOND_CONN);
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
        alwaysAllowTool: { serviceId: CONN, toolId: "send_status_update" },
      }),
    ];
    const before = await permissionsOf();
    stubGateway();
    await expect(run()).rejects.toMatchObject({
      code: "UNPROCESSABLE",
      message: expect.stringContaining("reaches another person"),
    });
    expect(decided).toEqual([]);
    expect(await permissionsOf()).toEqual(before);
  });

  it("fails closed when the audit row cannot be written", async () => {
    // A real write failure inside the transaction: a trigger that rejects
    // this suite's permission audit rows.
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION aaproof_reject_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.vault_id = '${WORKSPACE}' AND NEW.resource = 'policy' THEN
          RAISE EXCEPTION 'aaproof: audit write rejected';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(
      `CREATE TRIGGER aaproof_reject_audit BEFORE INSERT ON audit_logs
       FOR EACH ROW EXECUTE FUNCTION aaproof_reject_audit()`,
    );
    try {
      const before = await permissionsOf();
      stubGateway();
      await expect(run()).rejects.toThrow();
      expect(decided).toEqual([]);
      expect(await permissionsOf()).toEqual(before);

      // Control: the same flip under best-effort withAudit commits even
      // though its row is rejected, which is what the move prevents.
      const { withAudit } = await import("./audit-service");
      await withAudit(
        () => allowEverything(WORKSPACE, CONN),
        () => ({
          workspaceId: WORKSPACE,
          userId: USER,
          userEmail: `${USER}@x.test`,
          action: "update",
          resource: "policy",
        }),
      );
      expect((await permissionsOf()).allow).toContain("update_record");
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

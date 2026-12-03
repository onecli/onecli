import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * The audit ownership check and the failure rows, on real PostgreSQL.
 *
 *   - a row naming another tenant's organization, or a workspace of another
 *     organization, is refused and nothing is written; best effort logs and
 *     goes on, fail closed throws FORBIDDEN;
 *   - account-level rows (no organization, no workspace) still write;
 *   - the actions that end the actor's own membership still write their row
 *     (leaving an organization, an admin removing themselves). The first
 *     sign-in through a company login, which comes before the person's
 *     membership, is private code with its own unit test;
 *   - a 403 and a 404 on a route with a path id write one failure row, with
 *     the reason code and the caller's own organization; a 404 with no id and
 *     an unauthenticated 401 write none (the 401 is counted);
 *   - at most 60 failure rows per caller per minute;
 *   - a failure row holds no body, header or query text.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let audit: typeof import("../services/audit-service");
let failure: typeof import("../middleware/failure-audit");
let app: ReturnType<typeof import("../app").createApiApp>;

const P = "s9own-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const WS = `${P}ws`;
const OTHER_WS = `${P}other-ws`;
const OWNER = `${P}owner`;
const MEMBER = `${P}member`;
const OUTSIDER = `${P}outsider`;
const SESSION = "Bearer s9own-session";
const PLANTED = "planted-s9-value-6f1c";

const email = (id: string) => `${id}@example.com`;

const rows = async (where: Record<string, unknown> = {}) =>
  db.auditLog.findMany({
    where: { userId: { startsWith: P }, ...where },
    orderBy: { createdAt: "asc" },
  });

const cleanup = async () => {
  await db.auditLog.deleteMany({ where: { userId: { startsWith: P } } });
  await db.managingKey.deleteMany({ where: { userId: { startsWith: P } } });
  await db.agent.deleteMany({ where: { workspaceId: { in: [WS, OTHER_WS] } } });
  await db.workspace.deleteMany({ where: { id: { startsWith: P } } });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: [ORG, OTHER_ORG] } },
  });
  await db.organization.deleteMany({ where: { id: { in: [ORG, OTHER_ORG] } } });
  await db.user.deleteMany({ where: { id: { startsWith: P } } });
};

const seed = async () => {
  for (const id of [OWNER, MEMBER, OUTSIDER]) {
    await db.user.create({
      data: { id, email: email(id), externalAuthId: `${id}-auth`, name: id },
    });
  }
  for (const [org, owner, ws] of [
    [ORG, OWNER, WS],
    [OTHER_ORG, OUTSIDER, OTHER_WS],
  ] as const) {
    await db.organization.create({ data: { id: org, name: org, slug: org } });
    await db.organizationMember.create({
      data: {
        organizationId: org,
        userId: owner,
        userEmail: email(owner),
        role: "owner",
      },
    });
    await db.workspace.create({
      data: { id: ws, name: ws, organizationId: org, createdByUserId: owner },
    });
  }
  await db.organizationMember.create({
    data: {
      organizationId: ORG,
      userId: MEMBER,
      userEmail: email(MEMBER),
      role: "member",
    },
  });
};

const row = (
  userId: string,
  ids: { organizationId?: string; workspaceId?: string },
) => ({
  ...ids,
  userId,
  userEmail: email(userId),
  action: "update" as const,
  service: "secret" as const,
  metadata: { probe: true },
});

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  process.env.CREDENTIAL_PEPPER_SECRET =
    "s9-proof-credential-pepper-0123456789ab";
  // Hermetic: the gateway cache flush is an outbound call.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 404 })),
  );
  ({ db } = await import("@onecli/db"));
  audit = await import("../services/audit-service");
  failure = await import("../middleware/failure-audit");
  const { createApiApp } = await import("../app");
  // The cloud build injects its own session enforcer at boot; none here.
  const { initSessionEnforcer } =
    await import("../providers/session-enforcer.js");
  initSessionEnforcer(async () => null);
  // A stand-in for the build's access checker, as `keys.pg.test.ts` passes
  // it: an active member of the workspace's organization may use it.
  const memberOf = async (userId: string, organizationId: string) =>
    (await db.organizationMember.count({
      where: { userId, organizationId, status: { not: "suspended" } },
    })) > 0;
  app = createApiApp(
    {
      getSession: async (request) =>
        request.headers.get("authorization") === SESSION
          ? { id: `${OWNER}-auth`, email: email(OWNER) }
          : null,
    },
    {
      hooks: {
        accessCheck: {
          roleOf: async (userId, organizationId) =>
            (await memberOf(userId, organizationId)) ? "owner" : null,
          canUseVault: (userId, vault) =>
            memberOf(userId, vault.organizationId),
          anotherOwnerOf: async () => null,
          seesOrgRules: async () => false,
        },
      },
    },
  );
  await cleanup();
  await seed();
});

beforeEach(async () => {
  if (!PROOF_URL) return;
  await db.auditLog.deleteMany({ where: { userId: { startsWith: P } } });
  failure.resetFailureAudit();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (!PROOF_URL) return;
  await cleanup();
});

describe.skipIf(!PROOF_URL)("audit ownership (real PostgreSQL)", () => {
  it("writes a row whose ids belong to the actor", async () => {
    await audit.recordAuditEvent(row(OWNER, { organizationId: ORG }));
    await audit.recordAuditEvent(
      row(MEMBER, { organizationId: ORG, workspaceId: WS }),
    );
    await audit.recordAuditEvent(row(MEMBER, { workspaceId: WS }));
    const written = await rows();
    expect(
      written.map((r) => [r.userId, r.organizationId, r.workspaceId]),
    ).toEqual([
      [OWNER, ORG, null],
      [MEMBER, ORG, WS],
      [MEMBER, null, WS],
    ]);
    expect(written[0]).toMatchObject({
      status: "success",
      source: "app",
      metadata: { probe: true },
    });
  });

  it("refuses a row for another organization and writes nothing", async () => {
    await audit.recordAuditEvent(row(OWNER, { organizationId: OTHER_ORG }));
    await expect(
      audit.recordAuditEvent(row(OWNER, { organizationId: OTHER_ORG }), {
        failClosed: true,
      }),
    ).rejects.toMatchObject({ name: "ServiceError", code: "FORBIDDEN" });
    expect(await rows()).toEqual([]);
  });

  it("refuses a workspace from another organization", async () => {
    // Named alone, with the actor's own org, and with the workspace's org
    // (where the actor is no member): all refused.
    await audit.recordAuditEvent(row(OWNER, { workspaceId: OTHER_WS }));
    await audit.recordAuditEvent(
      row(OWNER, { organizationId: ORG, workspaceId: OTHER_WS }),
    );
    await audit.recordAuditEvent(
      row(OWNER, { organizationId: OTHER_ORG, workspaceId: OTHER_WS }),
    );
    await audit.recordAuditEvent(row(OWNER, { workspaceId: `${P}missing` }));
    expect(await rows()).toEqual([]);
  });

  it("refuses a suspended member", async () => {
    await db.organizationMember.update({
      where: { organizationId_userId: { organizationId: ORG, userId: MEMBER } },
      data: { status: "suspended" },
    });
    try {
      await audit.recordAuditEvent(row(MEMBER, { organizationId: ORG }));
      expect(await rows()).toEqual([]);
    } finally {
      await db.organizationMember.update({
        where: {
          organizationId_userId: { organizationId: ORG, userId: MEMBER },
        },
        data: { status: "active" },
      });
    }
  });

  it("still writes account-level rows (no organization, no workspace)", async () => {
    await audit.recordAuditEvent({
      userId: OUTSIDER,
      userEmail: email(OUTSIDER),
      action: "update",
      service: "auth",
      status: "failure",
    });
    expect(await rows()).toMatchObject([
      {
        userId: OUTSIDER,
        organizationId: null,
        workspaceId: null,
        status: "failure",
        metadata: null,
      },
    ]);
  });

  it("keeps the row of an action that ends the actor's own membership", async () => {
    const leaver = `${P}leaver`;
    await db.user.create({
      data: { id: leaver, email: email(leaver), externalAuthId: leaver },
    });
    await db.organizationMember.create({
      data: {
        organizationId: ORG,
        userId: leaver,
        userEmail: email(leaver),
        role: "member",
      },
    });
    const params = {
      organizationId: ORG,
      userId: leaver,
      userEmail: email(leaver),
      action: "delete" as const,
      service: "workspace" as const,
      metadata: { leftOrganization: true },
    };
    const leave = () =>
      db.organizationMember.delete({
        where: {
          organizationId_userId: { organizationId: ORG, userId: leaver },
        },
      });
    // Negative control: after the leave, the check refuses the row.
    await audit.withAudit(leave, () => params);
    expect(await rows({ userId: leaver })).toEqual([]);
    // `withAuditFirst` (web leaveTeam, an admin removing themselves) writes
    // it while the membership still exists.
    await db.organizationMember.create({
      data: {
        organizationId: ORG,
        userId: leaver,
        userEmail: email(leaver),
        role: "member",
      },
    });
    await audit.withAuditFirst(params, leave);
    expect(await rows({ userId: leaver })).toMatchObject([
      { organizationId: ORG, action: "delete", metadata: params.metadata },
    ]);
    await db.auditLog.deleteMany({ where: { userId: leaver } });
    await db.user.delete({ where: { id: leaver } });
  });

  it("writes one failure row on a 404 with a path id, in the caller's own org", async () => {
    const res = await app.request(`/v1/connections/${P}missing-conn/promote`, {
      method: "POST",
      headers: {
        authorization: SESSION,
        "x-workspace-id": WS,
        "x-planted": PLANTED,
        "content-type": "application/json",
      },
      body: JSON.stringify({ planted: PLANTED }),
    });
    expect(res.status).toBe(404);
    const written = await rows();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      userId: OWNER,
      organizationId: ORG,
      workspaceId: null,
      status: "failure",
      action: "create",
      service: "api-request",
      source: "api",
      metadata: {
        reason: "not_found",
        status: 404,
        method: "POST",
        route: "/v1/connections/:connectionId/promote",
        params: { connectionId: `${P}missing-conn` },
      },
    });
  });

  it("never stores body, header or query text in a failure row", async () => {
    const res = await app.request(`/v1/agents/${P}nope?planted=${PLANTED}`, {
      method: "PATCH",
      headers: {
        authorization: SESSION,
        "x-workspace-id": WS,
        "x-planted": PLANTED,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: PLANTED }),
    });
    expect(res.status).toBe(404);
    const written = await rows();
    expect(written).toHaveLength(1);
    expect(JSON.stringify(written)).not.toContain(PLANTED);
  });

  it("writes one failure row on a 403 with a path id", async () => {
    // A managing key that may only approve calls a route that needs
    // `manage`: auth knows the caller, then refuses with 403.
    const { createManagingKey } =
      await import("../services/managing-key-service");
    const { token } = await createManagingKey({
      organizationId: ORG,
      userId: OWNER,
      name: `${P}approve-only`,
      permissions: ["approve"],
      expiresAt: null,
      createdVia: "dashboard",
    });
    try {
      const res = await app.request(`/v1/agents/${P}any-agent`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}`, "x-workspace-id": WS },
      });
      expect(res.status).toBe(403);
      const written = await rows();
      expect(written).toMatchObject([
        {
          userId: OWNER,
          organizationId: ORG,
          status: "failure",
          metadata: {
            reason: "forbidden",
            status: 403,
            route: "/v1/agents/:agentId",
          },
        },
      ]);
      // The key's token never reaches the row.
      expect(JSON.stringify(written)).not.toContain(token);
    } finally {
      await db.managingKey.deleteMany({ where: { userId: OWNER } });
    }
  });

  it("writes no row for an unknown key's 401 on a route with an id", async () => {
    const res = await app.request(`/v2/keys/${P}some-key`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer oc_key_aaaaaaaaaaaa_${"x".repeat(43)}`,
      },
    });
    expect(res.status).toBe(401);
    expect(await rows()).toEqual([]);
  });

  it("writes no row for a 404 with no id, nor an unauthenticated 401", async () => {
    const before = failure.unidentifiedFailureCount();
    const noRoute = await app.request(`/v1/${P}nowhere/${P}x`, {
      headers: { authorization: SESSION, "x-workspace-id": WS },
    });
    expect(noRoute.status).toBe(404);
    const anon = await app.request(`/v1/agents/${P}a`, {
      method: "DELETE",
    });
    expect(anon.status).toBe(401);
    expect(await rows()).toEqual([]);
    expect(failure.unidentifiedFailureCount()).toBe(before + 1);
  });

  it("writes no row for the removed regenerate call's 404", async () => {
    // The call names an agent id, but no route matches it any more, so it
    // is a path nothing answers: no row, as for any unknown path.
    const res = await app.request(`/v1/agents/${P}missing/regenerate-token`, {
      method: "POST",
      headers: { authorization: SESSION, "x-workspace-id": WS },
    });
    expect(res.status).toBe(404);
    expect(await rows()).toEqual([]);
  });

  it("stops at 60 failure rows per caller per minute", async () => {
    for (let i = 0; i < failure.FAILURE_ROWS_PER_WINDOW + 5; i++) {
      const res = await app.request(`/v1/agents/${P}gone-${i}`, {
        method: "DELETE",
        headers: { authorization: SESSION, "x-workspace-id": WS },
      });
      expect(res.status).toBe(404);
    }
    expect(await rows({ status: "failure" })).toHaveLength(
      failure.FAILURE_ROWS_PER_WINDOW,
    );
  });
});

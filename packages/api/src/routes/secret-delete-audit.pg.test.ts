/**
 * `DELETE /v1/secrets/:secretId` over the REAL route on real PostgreSQL:
 * a delete that happened leaves one audit row that says so, and a delete
 * that did not happen leaves none that does. A refused one still gets the
 * failure row every refused `/v1` request with a path id gets.
 */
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
import type { ResourceHooks } from "../providers/hooks/resource-hooks";

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: ReturnType<typeof import("../app").createApiApp>;

const P = "secretdelaudit-";
const ORG = `${P}org`;
const WORKSPACE = `${P}ws`;
const OWNER = `${P}owner`;
const FOREIGN_ORG = `${P}foreign-org`;
const FOREIGN_WS = `${P}foreign-ws`;
const SELF_URL = "https://api.secretdelaudit.test";
const NAME = "delete-me-name";
const STORED = "stored-ciphertext-marker";

// Hermetic: the gateway flush is recorded, not sent. The api reaches the
// gateway through its door for the api (`POST /internal/cache/invalidate`),
// which needs an internal address and a secret of at least 32 characters.
const GATEWAY = "http://gateway.secretdelaudit.test";
const DOOR_SECRET = "secretdelaudit-door".repeat(2);
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
  async () => new Response("{}", { status: 200 }),
);

const del = (secretId: string) =>
  app.request(`/v1/secrets/${secretId}`, {
    method: "DELETE",
    headers: { "x-workspace-id": WORKSPACE },
  });

const plant = (id: string, workspaceId: string) =>
  db.secret.create({
    data: {
      id,
      name: NAME,
      type: "generic",
      scope: "workspace",
      workspaceId,
      hostPattern: "api.secretdelaudit.test",
      encryptedValue: STORED,
    },
  });

const audits = () =>
  db.auditLog.findMany({
    where: { userId: OWNER },
    orderBy: { createdAt: "asc" },
  });

/**
 * What a refused delete leaves: no row that says a secret was deleted, and
 * the one failure row of the refused request.
 */
const expectOnlyTheFailureRow = async (secretId: string) => {
  const rows = await audits();
  expect(rows.filter((r) => r.status === "success")).toHaveLength(0);
  expect(rows.filter((r) => r.resource === "secret")).toHaveLength(0);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    action: "delete",
    resource: "api-request",
    status: "failure",
    source: "api",
  });
  expect(rows[0]?.metadata).toMatchObject({
    reason: "not_found",
    status: 404,
    params: { secretId },
  });
};

const cleanup = async () => {
  const workspaces = { in: [WORKSPACE, FOREIGN_WS] };
  const orgs = { in: [ORG, FOREIGN_ORG] };
  await db.auditLog.deleteMany({ where: { userId: OWNER } });
  await db.secret.deleteMany({ where: { workspaceId: workspaces } });
  await db.organizationMember.deleteMany({ where: { organizationId: orgs } });
  await db.workspace.deleteMany({ where: { id: workspaces } });
  await db.organization.deleteMany({ where: { id: orgs } });
  await db.user.deleteMany({ where: { id: OWNER } });
};

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  process.env.GATEWAY_INTERNAL_URL = GATEWAY;
  process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
  vi.stubGlobal("fetch", fetchMock);
  ({ db } = await import("@onecli/db"));
  const providers = await import("../providers");
  providers.initSelfUrl(SELF_URL);
  const { createApiApp } = await import("../app");
  const resourceHooks: ResourceHooks = {
    beforeStartAgentSession: async () => {},
    beforeCreateSecret: async () => {},
    beforeCreateWorkspace: async () => {},
    workspaceLimit: async () => ({
      current: 0,
      limit: Infinity,
      plan: "enterprise",
    }),
  };
  // Edition-neutral, as allow-plain-http.pg.test.ts: the same file runs in
  // both lanes, with access decided by organization membership.
  const { initSessionEnforcer } =
    await import("../providers/session-enforcer.js");
  initSessionEnforcer(async () => null);
  const memberOf = async (userId: string, organizationId: string) =>
    (await db.organizationMember.count({
      where: { userId, organizationId, status: { not: "suspended" } },
    })) > 0;
  app = createApiApp(
    {
      getSession: async () => ({
        id: OWNER,
        email: `${OWNER}@example.com`,
      }),
    },
    {
      selfUrl: SELF_URL,
      hooks: {
        accessCheck: {
          roleOf: async (userId, organizationId) =>
            (await memberOf(userId, organizationId)) ? "owner" : null,
          canUseVault: (userId, vault) =>
            memberOf(userId, vault.organizationId),
          anotherOwnerOf: async () => null,
          seesOrgRules: async () => false,
        },
        connectionHooks: { beforeCreate: async () => {} },
        resourceHooks,
      },
    },
  );

  await cleanup();
  await db.organization.create({ data: { id: ORG, name: ORG, slug: ORG } });
  await db.workspace.create({
    data: { id: WORKSPACE, name: WORKSPACE, organizationId: ORG },
  });
  await db.organization.create({
    data: { id: FOREIGN_ORG, name: FOREIGN_ORG, slug: FOREIGN_ORG },
  });
  await db.workspace.create({
    data: { id: FOREIGN_WS, name: FOREIGN_WS, organizationId: FOREIGN_ORG },
  });
  await db.user.create({
    data: {
      id: OWNER,
      email: `${OWNER}@example.com`,
      externalAuthId: OWNER,
    },
  });
  await db.organizationMember.create({
    data: {
      organizationId: ORG,
      userId: OWNER,
      userEmail: `${OWNER}@example.com`,
      role: "owner",
    },
  });
});

beforeEach(async () => {
  if (!PROOF_URL) return;
  await db.auditLog.deleteMany({ where: { userId: OWNER } });
  await db.secret.deleteMany({
    where: { workspaceId: { in: [WORKSPACE, FOREIGN_WS] } },
  });
});

afterAll(async () => {
  if (!PROOF_URL) return;
  vi.unstubAllGlobals();
  await cleanup();
});

describe.skipIf(!PROOF_URL)(
  "the audit row of a workspace secret delete (real PostgreSQL)",
  () => {
    it("a delete leaves one audit row: delete, secret, from the API, the id only", async () => {
      const id = `${P}mine`;
      await plant(id, WORKSPACE);

      const res = await del(id);

      expect(res.status).toBe(204);
      // Soft: the row stays, marked, and leaves every read until destroyed.
      const kept = await db.secret.findUniqueOrThrow({ where: { id } });
      expect(kept.deletedAt).not.toBeNull();
      expect((await del(id)).status).toBe(404);
      const rows = (await audits()).filter((r) => r.status === "success");
      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row).toMatchObject({
        action: "delete",
        resource: "secret",
        source: "api",
        status: "success",
        workspaceId: WORKSPACE,
        userId: OWNER,
        userEmail: `${OWNER}@example.com`,
      });
      // Exactly the id: no name, no value.
      // The id, and how many waiting access requests the delete closed:
      // none waited for this secret.
      expect(row?.metadata).toEqual({ secretId: id, closedRequests: 0 });
      expect(JSON.stringify(row)).not.toContain(NAME);
      expect(JSON.stringify(row)).not.toContain(STORED);
    });

    it("a delete of an id that does not exist is a 404 and no row says a secret was deleted", async () => {
      const id = `${P}nobody`;

      const res = await del(id);

      expect(res.status).toBe(404);
      await expectOnlyTheFailureRow(id);
    });

    it("a delete of another organization's secret is a 404, deletes nothing, and no row says a secret was deleted", async () => {
      const id = `${P}theirs`;
      await plant(id, FOREIGN_WS);

      const res = await del(id);

      expect(res.status).toBe(404);
      expect(await db.secret.count({ where: { id } })).toBe(1);
      expect(
        (await db.secret.findUniqueOrThrow({ where: { id } })).deletedAt,
      ).toBeNull();
      await expectOnlyTheFailureRow(id);
    });
    it("a delete flushes the gateway for the request's own workspace", async () => {
      const id = `${P}flushed`;
      await plant(id, WORKSPACE);
      fetchMock.mockClear();

      const res = await del(id);

      expect(res.status).toBe(204);
      // One flush, by this workspace, through the door: nothing of the
      // caller's session is sent.
      const flushes = fetchMock.mock.calls.filter(([url]) =>
        url.endsWith("/internal/cache/invalidate"),
      );
      expect(flushes).toHaveLength(1);
      const [url, init] = flushes[0] ?? [];
      expect(url).toBe(`${GATEWAY}/internal/cache/invalidate`);
      expect(JSON.parse(String(init?.body))).toEqual({
        workspaceIds: [WORKSPACE],
      });
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
    });
  },
);

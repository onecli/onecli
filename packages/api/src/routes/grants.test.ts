import { beforeEach, describe, expect, it, vi } from "vitest";
import { successRows } from "../testing/audit-raw-mock";
import { oldKeyToken } from "../testing/old-key";

// The grants routes' HTTP contract: auth, param/body validation, status codes,
// and the service-call wiring (services are mocked — their laws live in
// grants-service.test.ts and grants-service.pg.test.ts).

const ORG_KEY = oldKeyToken("40", "organization");

await vi.hoisted(async () => {
  // With the default access check, an active member is the
  // owner. The suite tests the routes' HTTP contract, not role enforcement.
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(false);
  // A key is found by its hash, and a hash needs the pepper. A test
  // value, in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
});

const services = vi.hoisted(() => ({
  getAgentGrants: vi.fn(),
  getConnectionGrants: vi.fn(),
  setConnectionGrant: vi.fn(),
  removeConnectionGrant: vi.fn(),
  setSecretGrant: vi.fn(),
  removeSecretGrant: vi.fn(),
}));

/** Every audit row the routes write, in order. */
const auditCreate = vi.hoisted(() => vi.fn(async () => ({})));

/** The limits each audited transaction was opened with, in order. */
const txOptions = vi.hoisted(() => [] as unknown[]);

vi.mock("@onecli/db", async () => {
  const { auditRawAsCreate, mockTransaction } =
    await import("../testing/audit-raw-mock");
  const { mockedOldKeys } = await import("../testing/old-key-mock");
  const mock = {
    Prisma: {},
    db: {
      // The audit write's gateway flush goes through the gateway's door.
      // None is set up here, so the flush is skipped, which is what the
      // tests want.
      managingKey: mockedOldKeys([
        {
          key: ORG_KEY,
          userId: "user-1",
          organizationId: "org-1",
          workspaceId: null,
        },
      ]),
      user: { findUnique: async () => ({ email: "admin@example.com" }) },
      organizationMember: {
        // The default access check asks for an active membership.
        findFirst: async () => ({ userId: "user-1" }),
        findUnique: async () => ({
          organizationId: "org-1",
          userId: "user-1",
          role: "owner",
        }),
      },
      workspace: {
        findFirst: async ({ where }: { where: { id: string } }) =>
          where.id === "p1" ? { id: "p1", organizationId: "org-1" } : null,
        // The access check asks whether a vault is one person's own.
        findUnique: async () => ({ personalUserId: null }),
      },
      auditLog: { create: auditCreate },
      $executeRaw: auditRawAsCreate(auditCreate),
      // withAuditTx: the callback gets this same mock db as its client.
      $transaction: async (arg: unknown, options?: unknown) => {
        txOptions.push(options);
        return mockTransaction((): unknown => mock.db)(arg);
      },
    },
  };
  return mock;
});

vi.mock("../services/grants-service", () => ({
  getAgentGrants: services.getAgentGrants,
  getConnectionGrants: services.getConnectionGrants,
  setConnectionGrant: services.setConnectionGrant,
  removeConnectionGrant: services.removeConnectionGrant,
  setSecretGrant: services.setSecretGrant,
  removeSecretGrant: services.removeSecretGrant,
}));

vi.mock("../services/agent-service", () => ({
  getAgentDetail: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
}));

const { createApiApp } = await import("../app");

const app = createApiApp({ getSession: async () => null });

const AUTH = {
  authorization: `Bearer ${ORG_KEY}`,
  "x-workspace-id": "p1",
};
const SCOPE = { workspaceId: "p1", organizationId: "org-1" };
const GRANTS = {
  agentId: "a1",
  mode: "grants",
  connections: [],
  secrets: [],
};

beforeEach(() => {
  for (const fn of Object.values(services)) fn.mockReset();
  auditCreate.mockClear();
  txOptions.length = 0;
  services.getAgentGrants.mockResolvedValue(GRANTS);
  services.setConnectionGrant.mockResolvedValue({
    grants: GRANTS,
    changed: true,
    ruleIds: ["r1"],
    generation: 3,
  });
  services.removeConnectionGrant.mockResolvedValue({
    grants: GRANTS,
    changed: true,
    ruleIds: [],
    generation: 3,
  });
  services.getConnectionGrants.mockResolvedValue({
    connectionId: "c1",
    agents: [],
  });
  services.setSecretGrant.mockResolvedValue({
    grants: GRANTS,
    changed: true,
    ruleIds: ["r2"],
    generation: 3,
  });
  services.removeSecretGrant.mockResolvedValue({
    grants: GRANTS,
    changed: true,
    ruleIds: [],
    generation: 3,
  });
});

describe("agent grants routes", () => {
  it("requires auth", async () => {
    const res = await app.request("/v1/agents/a1/grants");
    expect(res.status).toBe(401);
  });

  it("GET returns the agent's grants with the workspace scope", async () => {
    const res = await app.request("/v1/agents/a1/grants", { headers: AUTH });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(GRANTS);
    expect(services.getAgentGrants).toHaveBeenCalledWith(SCOPE, "a1");
  });

  it("PUT rejects a malformed body with 422 and the standard error shape", async () => {
    const res = await app.request("/v1/agents/a1/grants/connections/c1", {
      method: "PUT",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ access: "custom", allow: [], ask: [] }),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("detach instead");
    expect(services.setConnectionGrant).not.toHaveBeenCalled();
  });

  it("PUT attaches and returns the updated grants", async () => {
    const res = await app.request("/v1/agents/a1/grants/connections/c1", {
      method: "PUT",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ access: "full" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(GRANTS);
    expect(services.setConnectionGrant).toHaveBeenCalledWith(
      SCOPE,
      "a1",
      "c1",
      { access: "full" },
      "user-1",
      // The transaction client from withAuditTx.
      expect.anything(),
    );
  });

  it("PUT carries the catch-all choices through, and rejects an unknown one", async () => {
    const put = (body: unknown) =>
      app.request("/v1/agents/a1/grants/connections/c1", {
        method: "PUT",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const custom = { access: "custom", allow: ["t"], ask: [] };

    expect(
      (await put({ ...custom, otherReads: "allow", otherWrites: "never" }))
        .status,
    ).toBe(200);
    expect(services.setConnectionGrant).toHaveBeenLastCalledWith(
      SCOPE,
      "a1",
      "c1",
      { ...custom, otherReads: "allow", otherWrites: "never" },
      "user-1",
      // The transaction client from withAuditTx.
      expect.anything(),
    );

    services.setConnectionGrant.mockClear();
    expect((await put({ ...custom, otherReads: "sometimes" })).status).toBe(
      422,
    );
    expect(services.setConnectionGrant).not.toHaveBeenCalled();
  });

  it("PUT maps the service's AWS-style refusal to a 422 with the standard error shape", async () => {
    const { ServiceError } = await import("../services/errors");
    services.setConnectionGrant.mockRejectedValueOnce(
      new ServiceError(
        "UNPROCESSABLE",
        '"aws" keeps requests outside its tool list closed',
      ),
    );
    const res = await app.request("/v1/agents/a1/grants/connections/c1", {
      method: "PUT",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        access: "custom",
        allow: ["t"],
        ask: [],
        otherReads: "allow",
      }),
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      error: {
        type: "validation_error",
        message: expect.stringContaining("closed"),
      },
    });
  });

  it("DELETE detaches with 204", async () => {
    const res = await app.request("/v1/agents/a1/grants/connections/c1", {
      method: "DELETE",
      headers: AUTH,
    });
    expect(res.status).toBe(204);
    expect(services.removeConnectionGrant).toHaveBeenCalledWith(
      SCOPE,
      "a1",
      "c1",
      "user-1",
      // The transaction client from withAuditTx.
      expect.anything(),
    );
  });
});

describe("a grant write's transaction limits", () => {
  // Each write publishes the vault's whole draft, so it runs with the vault
  // policy transaction's limits, not Prisma's five seconds. The limits
  // themselves are proven on real PostgreSQL (audit-fail-closed.pg.test.ts).
  it.each([
    ["PUT", "/v1/agents/a1/grants/connections/c1", { access: "full" }],
    ["DELETE", "/v1/agents/a1/grants/connections/c1", undefined],
    ["PUT", "/v1/connections/c1/grants/agents/a1", { access: "full" }],
    ["DELETE", "/v1/connections/c1/grants/agents/a1", undefined],
    ["PUT", "/v1/agents/a1/grants/secrets/s1", {}],
    ["DELETE", "/v1/agents/a1/grants/secrets/s1", undefined],
  ] as const)("%s %s", async (method, path, body) => {
    const res = await app.request(path, {
      method,
      headers: { ...AUTH, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(res.status).toBeLessThan(300);
    expect(txOptions).toEqual([{ timeout: 30_000, maxWait: 10_000 }]);
  });
});

describe("secret grant routes", () => {
  // The twin routes the web's attach-on-create drives (lib/api/grants.ts
  // PUTs `{}` — the route reads no body, only the params and the auth scope).

  it("PUT requires auth", async () => {
    const res = await app.request("/v1/agents/a1/grants/secrets/s1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(401);
    expect(services.setSecretGrant).not.toHaveBeenCalled();
  });

  it("PUT attaches with the workspace-fenced scope and returns the updated grants", async () => {
    const res = await app.request("/v1/agents/a1/grants/secrets/s1", {
      method: "PUT",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(GRANTS);
    expect(services.setSecretGrant).toHaveBeenCalledWith(
      SCOPE,
      "a1",
      "s1",
      "user-1",
      // The transaction client from withAuditTx.
      expect.anything(),
    );
  });

  it("DELETE detaches with 204 through the same workspace-fenced scope", async () => {
    const res = await app.request("/v1/agents/a1/grants/secrets/s1", {
      method: "DELETE",
      headers: AUTH,
    });
    expect(res.status).toBe(204);
    expect(services.removeSecretGrant).toHaveBeenCalledWith(
      SCOPE,
      "a1",
      "s1",
      "user-1",
      // The transaction client from withAuditTx.
      expect.anything(),
    );
  });
});

describe("connection grants routes", () => {
  it("GET returns the per-agent reverse view", async () => {
    const res = await app.request("/v1/connections/c1/grants", {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    expect(services.getConnectionGrants).toHaveBeenCalledWith(SCOPE, "c1");
  });

  it("PUT twins onto the same service", async () => {
    const res = await app.request("/v1/connections/c1/grants/agents/a1", {
      method: "PUT",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ access: "full" }),
    });
    expect(res.status).toBe(200);
    expect(services.setConnectionGrant).toHaveBeenCalledWith(
      SCOPE,
      "a1",
      "c1",
      { access: "full" },
      "user-1",
      // The transaction client from withAuditTx.
      expect.anything(),
    );
  });
});

describe("connection grant writes, from either side", () => {
  // The agent side (/v1/agents/:agentId/grants/connections/:connectionId) and
  // the connection side (/v1/connections/:connectionId/grants/agents/:agentId)
  // are the same write: the same service call, the same response, the same
  // audit row. Each case runs against both paths.
  const SIDES = [
    ["agent side", "/v1/agents/a1/grants/connections/c1"],
    ["connection side", "/v1/connections/c1/grants/agents/a1"],
  ] as const;

  const auditRow = (action: string, metadata: Record<string, unknown>) => ({
    data: {
      workspaceId: "p1",
      userId: "user-1",
      userEmail: "admin@example.com",
      service: "grant",
      source: "api",
      action,
      status: "success",
      metadata,
    },
  });

  const put = (path: string, body: unknown, headers = AUTH) =>
    app.request(path, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  describe.each(SIDES)("%s", (_side, path) => {
    it("PUT without auth is 401 and writes nothing", async () => {
      const res = await app.request(path, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ access: "full" }),
      });
      expect(res.status).toBe(401);
      expect(services.setConnectionGrant).not.toHaveBeenCalled();
      expect(auditCreate).not.toHaveBeenCalled();
    });

    it("PUT for a workspace outside the caller's org is refused and writes nothing", async () => {
      const res = await put(
        path,
        { access: "full" },
        { ...AUTH, "x-workspace-id": "other-org-ws" },
      );
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(services.setConnectionGrant).not.toHaveBeenCalled();
      expect(auditCreate).not.toHaveBeenCalled();
    });

    it("PUT with an invalid body is 422 and writes nothing", async () => {
      const res = await put(path, { access: "custom", allow: [], ask: [] });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        error: {
          type: "validation_error",
          message: expect.stringContaining("detach instead"),
        },
      });
      expect(services.setConnectionGrant).not.toHaveBeenCalled();
      expect(auditCreate).not.toHaveBeenCalled();
    });

    it("PUT with a body that is not JSON is 422 and writes nothing", async () => {
      const res = await app.request(path, {
        method: "PUT",
        headers: { ...AUTH, "content-type": "application/json" },
        body: "{not json",
      });
      expect(res.status).toBe(422);
      expect(services.setConnectionGrant).not.toHaveBeenCalled();
      expect(auditCreate).not.toHaveBeenCalled();
    });

    it("PUT returns the grants and audits the write, resources preserved", async () => {
      const res = await put(path, { access: "full" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(GRANTS);
      expect(services.setConnectionGrant).toHaveBeenCalledWith(
        SCOPE,
        "a1",
        "c1",
        { access: "full" },
        "user-1",
        // The transaction client from withAuditTx.
        expect.anything(),
      );
      expect(auditCreate.mock.calls).toEqual([
        [
          auditRow("update", {
            agentId: "a1",
            connectionId: "c1",
            access: "full",
            resources: "preserved",
            changed: true,
            ruleIds: ["r1"],
          }),
        ],
      ]);
    });

    it("PUT audits a cleared resources restriction", async () => {
      services.setConnectionGrant.mockResolvedValueOnce({
        grants: GRANTS,
        changed: false,
        ruleIds: [],
        generation: 4,
      });
      const res = await put(path, { access: "default", resources: null });
      expect(res.status).toBe(200);
      expect(services.setConnectionGrant).toHaveBeenCalledWith(
        SCOPE,
        "a1",
        "c1",
        { access: "default", resources: null },
        "user-1",
        // The transaction client from withAuditTx.
        expect.anything(),
      );
      expect(auditCreate.mock.calls).toEqual([
        [
          auditRow("update", {
            agentId: "a1",
            connectionId: "c1",
            access: "default",
            resources: "cleared",
            changed: false,
            ruleIds: [],
          }),
        ],
      ]);
    });

    it("PUT audits a set resources restriction, never its values", async () => {
      const custom = {
        access: "custom",
        allow: ["t"],
        ask: [],
        resources: { repositories: ["acme/secret-repo"] },
      };
      const res = await put(path, custom);
      expect(res.status).toBe(200);
      expect(services.setConnectionGrant).toHaveBeenCalledWith(
        SCOPE,
        "a1",
        "c1",
        custom,
        "user-1",
        // The transaction client from withAuditTx.
        expect.anything(),
      );
      expect(auditCreate.mock.calls).toEqual([
        [
          auditRow("update", {
            agentId: "a1",
            connectionId: "c1",
            access: "custom",
            resources: "set",
            changed: true,
            ruleIds: ["r1"],
          }),
        ],
      ]);
    });

    it("PUT maps a service refusal to its status and writes no audit row", async () => {
      const { ServiceError } = await import("../services/errors");
      services.setConnectionGrant.mockRejectedValueOnce(
        new ServiceError("NOT_FOUND", "Connection not found"),
      );
      const res = await put(path, { access: "full" });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({
        error: { message: "Connection not found" },
      });
      expect(successRows(auditCreate.mock.calls)).toEqual([]);
    });

    it("DELETE detaches with an empty 204 and audits the removal", async () => {
      services.removeConnectionGrant.mockResolvedValueOnce({
        grants: GRANTS,
        changed: false,
        ruleIds: ["ignored"],
        generation: 3,
      });
      const res = await app.request(path, { method: "DELETE", headers: AUTH });
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      expect(services.removeConnectionGrant).toHaveBeenCalledWith(
        SCOPE,
        "a1",
        "c1",
        "user-1",
        // The transaction client from withAuditTx.
        expect.anything(),
      );
      expect(auditCreate.mock.calls).toEqual([
        [
          auditRow("delete", {
            agentId: "a1",
            connectionId: "c1",
            changed: false,
          }),
        ],
      ]);
    });

    it("DELETE without auth is 401 and writes nothing", async () => {
      const res = await app.request(path, { method: "DELETE" });
      expect(res.status).toBe(401);
      expect(services.removeConnectionGrant).not.toHaveBeenCalled();
      expect(auditCreate).not.toHaveBeenCalled();
    });

    it("DELETE maps a service refusal to its status and writes no audit row", async () => {
      const { ServiceError } = await import("../services/errors");
      services.removeConnectionGrant.mockRejectedValueOnce(
        new ServiceError("NOT_FOUND", "Agent not found"),
      );
      const res = await app.request(path, { method: "DELETE", headers: AUTH });
      expect(res.status).toBe(404);
      expect(successRows(auditCreate.mock.calls)).toEqual([]);
    });
  });
});

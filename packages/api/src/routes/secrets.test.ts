import { beforeEach, describe, expect, it, vi } from "vitest";
import { successRows } from "../testing/audit-raw-mock";
import { oldKeyToken } from "../testing/old-key";

// The secret routes' three writes: each flushes the gateway once, by the
// vault it was checked against. All three are audited writes: the audit
// write leaves the row and then makes that one flush. The flush is a mock
// here, so every call and its scope is seen.

const ORG_KEY = oldKeyToken("44", "organization");

vi.hoisted(() => {
  // A key is found by its hash, and a hash needs the pepper. A test
  // value, in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
});

// The caller is an owner, so the suite reads the same with role checks on
// or off, and it runs on both lanes.

const services = vi.hoisted(() => ({
  listSecrets: vi.fn(),
  createSecret: vi.fn(),
  updateSecret: vi.fn(),
  deleteSecret: vi.fn(),
}));

/** What happened, in order: the service call, the audit row, the flush. */
const order = vi.hoisted(() => [] as string[]);
const flush = vi.hoisted(() =>
  vi.fn(async (scope: unknown) => {
    void scope;
    order.push("flush");
  }),
);
const auditCreate = vi.hoisted(() =>
  vi.fn(async (args: { data: Record<string, unknown> }) => {
    void args;
    order.push("audit");
    return {};
  }),
);

vi.mock("@onecli/db", async () => {
  const { auditRawAsCreate, mockTransaction } =
    await import("../testing/audit-raw-mock");
  const { mockedOldKeys } = await import("../testing/old-key-mock");
  const mock = {
    Prisma: {},
    db: {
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
        // Sign-in asks whether the key's person is still an active member.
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
      },
      auditLog: { create: auditCreate },
      $executeRaw: auditRawAsCreate(auditCreate),
      $transaction: async (arg: unknown) =>
        mockTransaction((): unknown => mock.db)(arg),
    },
  };
  return mock;
});

vi.mock("../services/secret-service", async (original) => ({
  // The real rule for what a rotation is: a pure function of the body.
  isRotation: (await original<typeof import("../services/secret-service")>())
    .isRotation,
  ...services,
}));

vi.mock("../lib/gateway-invalidate", async (original) => ({
  ...(await original<typeof import("../lib/gateway-invalidate")>()),
  flushGatewayCache: flush,
}));

const { createApiApp } = await import("../app");
const { ServiceError } = await import("../services/errors");
const { initResourceHooks } = await import("../providers/hooks/resource-hooks");
const { fixedAccessCheck } = await import("../testing/fixed-access-check");
// The limits a plan sets before a create are not this suite's subject.
initResourceHooks({
  beforeStartAgentSession: async () => {},
  beforeCreateSecret: async () => {},
  beforeCreateWorkspace: async () => {},
  workspaceLimit: async () => ({ current: 0, limit: Infinity, plan: "none" }),
});
// The caller is an owner on either lane: a build's own access check is
// passed in as a build would, so the hosted lane has one too.
const app = createApiApp(
  { getSession: async () => null },
  { hooks: { accessCheck: fixedAccessCheck("owner") } },
);

const AUTH = {
  authorization: `Bearer ${ORG_KEY}`,
  "x-workspace-id": "p1",
  "content-type": "application/json",
};

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: AUTH,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const rows = () =>
  auditCreate.mock.calls.map(([arg]) => ({
    action: arg.data.action,
    resource: arg.data.resource,
    workspaceId: arg.data.workspaceId,
    metadata: arg.data.metadata,
  }));

beforeEach(() => {
  for (const fn of Object.values(services)) fn.mockReset();
  auditCreate.mockClear();
  flush.mockClear();
  order.length = 0;
  const done = (name: string, value: unknown) => async () => {
    order.push(name);
    return value;
  };
  services.createSecret.mockImplementation(
    done("create", { id: "s1", name: "Key", type: "generic" }),
  );
  services.updateSecret.mockImplementation(done("update", undefined));
  services.deleteSecret.mockImplementation(done("delete", undefined));
});

describe("a write to a vault's key is audited, then flushed by that vault", () => {
  it("an update: the service call, its audit row, then one flush of the vault", async () => {
    const res = await send("PATCH", "/v1/secrets/s1", { name: "Renamed" });
    expect(res.status).toBe(200);
    expect(services.updateSecret).toHaveBeenCalledWith(
      { workspaceId: "p1" },
      "s1",
      { name: "Renamed" },
      { userId: "user-1" },
    );
    expect(rows()).toEqual([
      {
        action: "update",
        resource: "secret",
        workspaceId: "p1",
        metadata: { secretId: "s1" },
      },
    ]);
    expect(flush.mock.calls).toEqual([[{ workspaceId: "p1" }]]);
    expect(order).toEqual(["update", "audit", "flush"]);
  });

  it("an update with a new value is a rotation: audited rotate, then one flush", async () => {
    const res = await send("PATCH", "/v1/secrets/s1", { value: "sk-new" });
    expect(res.status).toBe(200);
    expect(services.updateSecret).toHaveBeenCalledWith(
      { workspaceId: "p1" },
      "s1",
      { value: "sk-new" },
      { userId: "user-1" },
    );
    expect(rows().map((r) => r.action)).toEqual(["rotate"]);
    expect(JSON.stringify(rows())).not.toContain("sk-new");
    expect(flush.mock.calls).toEqual([[{ workspaceId: "p1" }]]);
  });

  it("an update that turns plain http on records the setting, and still flushes", async () => {
    const res = await send("PATCH", "/v1/secrets/s1", {
      allowPlainHttp: true,
    });
    expect(res.status).toBe(200);
    expect(rows()[0]?.metadata).toEqual({
      secretId: "s1",
      allowPlainHttp: true,
    });
    expect(flush.mock.calls).toEqual([[{ workspaceId: "p1" }]]);
  });

  it("an update the service refuses writes no success row and flushes nothing", async () => {
    // As the service refuses a key that is not this vault's.
    services.updateSecret.mockRejectedValue(
      new ServiceError("NOT_FOUND", "Secret not found"),
    );
    const res = await send("PATCH", "/v1/secrets/s1", { name: "Renamed" });
    expect(res.status).toBe(404);
    expect(flush).not.toHaveBeenCalled();
    expect(successRows(auditCreate.mock.calls)).toEqual([]);
  });

  it("a body that is not valid changes nothing and flushes nothing", async () => {
    const res = await send("PATCH", "/v1/secrets/s1", {
      allowPlainHttp: "yes",
    });
    expect(res.status).toBe(400);
    expect(services.updateSecret).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
  });

  it("a create and a removal flush the vault once each", async () => {
    const created = await send("POST", "/v1/secrets", {
      name: "Key",
      type: "generic",
      value: "sk-value",
      hostPattern: "api.example.test",
      injectionConfig: { headerName: "x-key" },
    });
    expect(created.status).toBe(201);
    expect(flush.mock.calls).toEqual([[{ workspaceId: "p1" }]]);

    flush.mockClear();
    const removed = await send("DELETE", "/v1/secrets/s1");
    expect(removed.status).toBe(204);
    // The route hands the delete a count to fill: the access requests it
    // closed, for the audit row.
    expect(services.deleteSecret).toHaveBeenCalledWith(
      { workspaceId: "p1" },
      "s1",
      { count: 0 },
    );
    expect(flush.mock.calls).toEqual([[{ workspaceId: "p1" }]]);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { oldKeyToken } from "../testing/old-key";

// The agents routes' HTTP contract: body validation, the service-call
// wiring, and the quota-hook ordering. Services are mocked — their laws live
// in agent-service.test.ts and agent-service.pg.test.ts.

const ORG_KEY = oldKeyToken("42", "organization");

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

const auditCreate = vi.hoisted(() => vi.fn(async () => ({})));

const services = vi.hoisted(() => ({
  getAgentDetail: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
  setAgentImage: vi.fn(),
  clearAgentImage: vi.fn(),
}));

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
      // API-key auth reads only the email.
      user: {
        findUnique: async () => ({ id: "user-1", email: "admin@example.com" }),
      },
      organizationMember: {
        findUnique: async () => ({
          organizationId: "org-1",
          userId: "user-1",
          role: "owner",
        }),
        findFirst: async () => ({ organizationId: "org-1", userId: "user-1" }),
      },
      workspace: {
        findFirst: async ({ where }: { where: { id: string } }) =>
          where.id === "p1"
            ? { id: "p1", organizationId: "org-1", createdByUserId: "user-1" }
            : null,
        findUnique: async () => ({ organizationId: "org-1" }),
      },
      auditLog: { create: auditCreate },
      $executeRaw: auditRawAsCreate(auditCreate),
      // withAuditTx: the callback gets this same mock db as its client.
      $transaction: mockTransaction((): unknown => mock.db),
    },
  };
  return mock;
});

vi.mock("../services/agent-service", () => ({
  getAgentDetail: services.getAgentDetail,
  updateAgent: services.updateAgent,
  deleteAgent: services.deleteAgent,
}));

vi.mock("../services/agent-image-service", () => ({
  setAgentImage: services.setAgentImage,
  clearAgentImage: services.clearAgentImage,
  // The route reads the cap for its mid-stream gate — a real number, so the
  // 413 arm below can actually cross it.
  MAX_AGENT_IMAGE_BYTES: 1024 * 1024,
}));

const { createApiApp } = await import("../app");

const app = createApiApp({ getSession: async () => null });

const AUTH = {
  authorization: `Bearer ${ORG_KEY}`,
  "x-workspace-id": "p1",
  "content-type": "application/json",
};

beforeEach(() => {
  for (const fn of Object.values(services)) fn.mockReset();
  services.updateAgent.mockResolvedValue(undefined);
});

describe("PATCH /v1/agents/:agentId", () => {
  it("renames through updateAgent", async () => {
    const res = await app.request("/v1/agents/a1", {
      method: "PATCH",
      headers: AUTH,
      body: JSON.stringify({ name: "Renamed" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(services.updateAgent).toHaveBeenCalledWith("p1", "a1", {
      name: "Renamed",
    });
  });

  it("400s an empty patch without touching the service", async () => {
    const res = await app.request("/v1/agents/a1", {
      method: "PATCH",
      headers: AUTH,
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(services.updateAgent).not.toHaveBeenCalled();
  });
});

describe("PUT/DELETE /v1/agents/:agentId/image", () => {
  // Raw-binary headers, NOT the JSON `AUTH` (its content-type would lie).
  const BIN_AUTH = {
    authorization: `Bearer ${ORG_KEY}`,
    "x-workspace-id": "p1",
    "content-type": "image/png",
  };
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it("requires auth", async () => {
    const res = await app.request("/v1/agents/a1/image", {
      method: "PUT",
      body: PNG,
    });
    expect(res.status).toBe(401);
    expect(services.setAgentImage).not.toHaveBeenCalled();
  });

  it("stores the raw bytes workspace-fenced and answers the public URL", async () => {
    services.setAgentImage.mockResolvedValue({
      imageUrl: "https://api.example.com/v1/agent-images/a1/k",
    });
    const res = await app.request("/v1/agents/a1/image", {
      method: "PUT",
      headers: BIN_AUTH,
      body: PNG,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      imageUrl: "https://api.example.com/v1/agent-images/a1/k",
    });
    const [ws, id, bytes] = services.setAgentImage.mock.calls[0] as [
      string,
      string,
      Buffer,
    ];
    expect([ws, id]).toEqual(["p1", "a1"]);
    expect(Buffer.from(bytes).equals(PNG)).toBe(true);
    // Audited: the avatar is externally visible content and this route is
    // its only door. Ids only — never the bytes or the serving key.
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "update",
          service: "agent",
          source: "api",
          metadata: { agentId: "a1", field: "image" },
        }),
      }),
    );
  });

  it("413s past the cap in the CANONICAL error shape, service untouched", async () => {
    const res = await app.request("/v1/agents/a1/image", {
      method: "PUT",
      headers: BIN_AUTH,
      body: Buffer.alloc(1024 * 1024 + 1, 0x89),
    });
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.error.message).toMatch(/capped/);
    expect(body.error.type).toBe("invalid_request_error");
    expect(services.setAgentImage).not.toHaveBeenCalled();
  });

  it("422s an empty body", async () => {
    const res = await app.request("/v1/agents/a1/image", {
      method: "PUT",
      headers: BIN_AUTH,
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error.message).toBe("The image is empty.");
    expect(services.setAgentImage).not.toHaveBeenCalled();
  });

  it("DELETE clears workspace-fenced, audited, and answers 204", async () => {
    services.clearAgentImage.mockResolvedValue(undefined);
    const res = await app.request("/v1/agents/a1/image", {
      method: "DELETE",
      headers: AUTH,
    });
    expect(res.status).toBe(204);
    expect(services.clearAgentImage).toHaveBeenCalledWith("p1", "a1");
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "delete",
          service: "agent",
          source: "api",
          metadata: { agentId: "a1", field: "image" },
        }),
      }),
    );
  });
});

describe("POST /v1/agents/:agentId/regenerate-token is removed", () => {
  // Nothing gives an agent a new old token. The call
  // answers 404 like any unknown path, with no stub and no reason text.
  // The released CLI 2.11.0 still has `onecli agents regenerate-token`.
  it("answers the unknown-path 404 and touches no agent service", async () => {
    auditCreate.mockClear();
    const res = await app.request("/v1/agents/a1/regenerate-token", {
      method: "POST",
      headers: AUTH,
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: {
        message: expect.stringContaining(
          "Unrecognized request URL (POST: /v1/agents/a1/regenerate-token)",
        ),
        type: "invalid_request_error",
      },
    });
    for (const fn of Object.values(services)) expect(fn).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it("is the same 404 as a path that never existed", async () => {
    const shape = async (path: string) => {
      const res = await app.request(path, { method: "POST", headers: AUTH });
      const body = (await res.json()) as { error: { type: string } };
      return [res.status, Object.keys(body.error).sort(), body.error.type];
    };
    expect(await shape("/v1/agents/a1/regenerate-token")).toEqual(
      await shape("/v1/agents/a1/never-existed"),
    );
  });

  it("still asks who is calling first", async () => {
    const res = await app.request("/v1/agents/a1/regenerate-token", {
      method: "POST",
    });
    expect(res.status).toBe(401);
  });
});

describe("the default-agent surface is gone", () => {
  // The concept retired: nothing is seeded, every agent is deletable, and
  // omitting `agent=` at /v1/container-config only resolves a pre-v2
  // workspace's legacy default. These are 410s rather than 404s so a stale
  // client reads why.
  it.each([
    ["GET", "/v1/agents/default", /default-agent concept is retired/i],
    ["POST", "/v1/agents/a1/set-default", /default-agent concept is retired/i],
  ])("%s %s answers 410 with the reason", async (method, path, reason) => {
    const res = await app.request(path, { method, headers: AUTH });
    expect(res.status).toBe(410);
    expect((await res.json()).error.message).toMatch(reason);
  });

  it("does not shadow a real agent id — GET /v1/agents/:id still works", async () => {
    // `/default` is a literal path on the same base; the live route must win
    // for every other id.
    services.getAgentDetail.mockResolvedValue({ id: "a1", name: "A" });
    const res = await app.request("/v1/agents/a1", { headers: AUTH });
    expect(res.status).toBe(200);
  });
});

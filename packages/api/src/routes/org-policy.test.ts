import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import type { ApiEnv } from "../types";

// Route-level tests for the unified policy API, exercised through the org
// router (which reuses the shared registerPolicyRoutes handlers): the admin
// gate, the discriminated-union validation → 422, status codes, and the
// ServiceError → status mapping. The service layer is mocked.

// Editing is gated off by default during the cutover; enable it for these
// mutation tests (the gate itself is covered separately).

// The key is made in the hoisted block: this file imports the app at the
// top, so the stand-in database is built before any plain `const` is set.
const ORG_KEY = await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(true);
  process.env.SECRET_ENCRYPTION_KEY = "test-secret";
  process.env.OAUTH_STATE_SECRET = "test-secret";
  // A key is found by its hash, and a hash needs the pepper. A test
  // value, in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
  const { oldKeyToken } = await import("../testing/old-key");
  return oldKeyToken("41", "organization");
});

const store = vi.hoisted(() => ({
  members: [] as { organizationId: string; userId: string; role: string }[],
  throwOnCreate: null as null | "FORBIDDEN" | "UNPROCESSABLE",
  throwOnReorder: null as null | "CONFLICT",
  throwOnUpdate: null as null | "CONFLICT",
  throwOnGet: null as null | "NOT_FOUND",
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
      user: {
        findUnique: async () => ({ email: "admin@example.com" }),
      },
      organizationMember: {
        // Sign-in asks whether the key's person is still an active member.
        findFirst: async ({
          where,
        }: {
          where: { organizationId: string; userId: string };
        }) => {
          const member = store.members.find(
            (m) =>
              m.organizationId === where.organizationId &&
              m.userId === where.userId,
          );
          return member ? { userId: member.userId } : null;
        },
        findUnique: async ({
          where,
        }: {
          where: {
            organizationId_userId: { organizationId: string; userId: string };
          };
        }) => {
          const { organizationId, userId } = where.organizationId_userId;
          return (
            store.members.find(
              (m) => m.organizationId === organizationId && m.userId === userId,
            ) ?? null
          );
        },
      },
      auditLog: { create: async () => ({}) },
    },
  };
  const db = (mock as { db: Record<string, unknown> }).db;
  db.$executeRaw ??= auditRawAsCreate(async () => ({}));
  db.$transaction ??= mockTransaction(() => db);
  return mock;
});

const calls = vi.hoisted(() => ({
  create: 0,
  reorder: 0,
  publish: 0,
  del: 0,
}));

vi.mock("../services/policy-service", async () => {
  const { ServiceError } = await import("../services/errors");
  const rule = {
    id: "r1",
    scope: "organization",
    status: "draft",
    generation: 0,
    priority: 1,
    enabled: true,
    isDefault: false,
    name: "R",
    description: null,
    action: "allow",
    rateLimit: null,
    rateLimitWindow: null,
    requireApproval: false,
    conditions: null,
    identities: [],
    targets: [],
    createdAt: new Date(),
  };
  return {
    listPolicyRules: async () => [rule],
    getPolicyRule: async () => {
      if (store.throwOnGet) throw new ServiceError(store.throwOnGet, "nope");
      return rule;
    },
    createPolicyRule: async () => {
      if (store.throwOnCreate)
        throw new ServiceError(store.throwOnCreate, "gated");
      calls.create += 1;
      return rule;
    },
    updatePolicyRule: async () => {
      if (store.throwOnUpdate)
        throw new ServiceError(
          store.throwOnUpdate,
          "Edit this rule in its vault.",
        );
      return rule;
    },
    deletePolicyRule: async () => {
      calls.del += 1;
    },
    reorderPolicyRules: async () => {
      if (store.throwOnReorder)
        throw new ServiceError(store.throwOnReorder, "stale");
      calls.reorder += 1;
      return [rule];
    },
    getPolicyDefault: async () => ({ ...rule, id: "d1", isDefault: true }),
    setPolicyDefaultAction: async () => ({
      ...rule,
      id: "d1",
      isDefault: true,
      action: "block",
    }),
    publishPolicy: async () => {
      calls.publish += 1;
      return { generation: 1, ruleCount: 1 };
    },
  };
});

import { createApiApp } from "../app";
import { membershipAccessCheck } from "../testing/membership-access-check";

const nullSession = { getSession: async () => null };

let app: Hono<ApiEnv>;
beforeAll(() => {
  // `/org/policy` is mounted by the shared block in `createApiApp` since the
  // licensing split; mounting it again here would run its admin middleware twice.
  app = createApiApp(nullSession, { accessCheck: membershipAccessCheck });
});

const authed = { headers: { Authorization: `Bearer ${ORG_KEY}` } };

const post = (path: string, body: unknown) => ({
  ...authed,
  method: "POST",
  body: JSON.stringify(body),
});

beforeEach(() => {
  store.members = [
    { organizationId: "org-1", userId: "user-1", role: "admin" },
  ];
  store.throwOnCreate = null;
  store.throwOnReorder = null;
  store.throwOnUpdate = null;
  store.throwOnGet = null;
  calls.create = 0;
  calls.reorder = 0;
  calls.publish = 0;
  calls.del = 0;
});

const validRule = {
  name: "Allow Gmail read",
  action: "allow",
  identities: [{ type: "agent", id: "agent-1" }],
  targets: [{ kind: "app", provider: "gmail", tools: ["read"] }],
};

describe("authz", () => {
  it("lists rules for admins", async () => {
    const res = await app.request("/v1/org/policy/rules", authed);
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveLength(1);
  });

  it("accepts ?status=published", async () => {
    const res = await app.request(
      "/v1/org/policy/rules?status=published",
      authed,
    );
    expect(res.status).toBe(200);
  });

  it("422s an invalid ?status", async () => {
    const res = await app.request("/v1/org/policy/rules?status=bogus", authed);
    expect(res.status).toBe(422);
  });

  it("rejects an org key whose user is below admin (the demotion re-check)", async () => {
    store.members = [
      { organizationId: "org-1", userId: "user-1", role: "member" },
    ];
    const res = await app.request("/v1/org/policy/rules", authed);
    expect(res.status).toBe(401);
  });

  it("401s without credentials", async () => {
    const res = await app.request("/v1/org/policy/rules");
    expect(res.status).toBe(401);
  });
});

describe("POST /rules", () => {
  it("creates a rule (201)", async () => {
    const res = await app.request("/v1/org/policy/rules", post("/", validRule));
    expect(res.status).toBe(201);
    expect(calls.create).toBe(1);
  });

  it("422s when an identity omits its type (discriminated union)", async () => {
    const res = await app.request(
      "/v1/org/policy/rules",
      post("/", { ...validRule, identities: [{ id: "agent-1" }] }),
    );
    expect(res.status).toBe(422);
    expect(calls.create).toBe(0);
  });

  it("422s when an app target omits its provider (kind shape)", async () => {
    const res = await app.request(
      "/v1/org/policy/rules",
      post("/", { ...validRule, targets: [{ kind: "app" }] }),
    );
    expect(res.status).toBe(422);
  });

  it("422s when modifiers are set on a block action", async () => {
    const res = await app.request(
      "/v1/org/policy/rules",
      post("/", { name: "B", action: "block", requireApproval: true }),
    );
    expect(res.status).toBe(422);
  });

  it("422s when rateLimit is set without a window", async () => {
    const res = await app.request(
      "/v1/org/policy/rules",
      post("/", { name: "R", action: "allow", rateLimit: 10 }),
    );
    expect(res.status).toBe(422);
  });

  it("403s when the plan gate rejects a paid modifier", async () => {
    store.throwOnCreate = "FORBIDDEN";
    const res = await app.request(
      "/v1/org/policy/rules",
      post("/", { ...validRule, requireApproval: true }),
    );
    expect(res.status).toBe(403);
  });
});

describe("item ops", () => {
  it("404s an unknown rule", async () => {
    store.throwOnGet = "NOT_FOUND";
    const res = await app.request("/v1/org/policy/rules/nope", authed);
    expect(res.status).toBe(404);
  });

  it("deletes a rule (204)", async () => {
    const res = await app.request("/v1/org/policy/rules/r1", {
      ...authed,
      method: "DELETE",
    });
    expect(res.status).toBe(204);
    expect(calls.del).toBe(1);
  });
});

describe("PUT /rules/order", () => {
  it("reorders (200)", async () => {
    const res = await app.request("/v1/org/policy/rules/order", {
      ...authed,
      method: "PUT",
      body: JSON.stringify({ orderedIds: ["r1"] }),
    });
    expect(res.status).toBe(200);
    expect(calls.reorder).toBe(1);
  });

  it("422s an empty order", async () => {
    const res = await app.request("/v1/org/policy/rules/order", {
      ...authed,
      method: "PUT",
      body: JSON.stringify({ orderedIds: [] }),
    });
    expect(res.status).toBe(422);
  });

  it("409s a stale rule set", async () => {
    store.throwOnReorder = "CONFLICT";
    const res = await app.request("/v1/org/policy/rules/order", {
      ...authed,
      method: "PUT",
      body: JSON.stringify({ orderedIds: ["r1"] }),
    });
    expect(res.status).toBe(409);
  });
});

describe("editing a rule", () => {
  const patch = (body: object) =>
    app.request("/v1/org/policy/rules/r1", {
      ...authed,
      method: "PATCH",
      body: JSON.stringify(body),
    });

  it("updates a rule (200)", async () => {
    const res = await patch({ name: "renamed" });
    expect(res.status).toBe(200);
  });

  it("409s an edit the service refuses for a rule naming a vault, with the one error shape", async () => {
    store.throwOnUpdate = "CONFLICT";
    const res = await patch({ identities: [] });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: {
        message: "Edit this rule in its vault.",
        type: "invalid_request_error",
      },
    });
  });
});

describe("default + publish", () => {
  it("gets the default rule", async () => {
    const res = await app.request("/v1/org/policy/default", authed);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ isDefault: true });
  });

  it("sets the default action", async () => {
    const res = await app.request("/v1/org/policy/default", {
      ...authed,
      method: "PATCH",
      body: JSON.stringify({ action: "block" }),
    });
    expect(res.status).toBe(200);
  });

  it("422s an invalid default action", async () => {
    const res = await app.request("/v1/org/policy/default", {
      ...authed,
      method: "PATCH",
      body: JSON.stringify({ action: "rate_limit" }),
    });
    expect(res.status).toBe(422);
  });

  it("keeps the publish endpoint for older CLIs (200)", async () => {
    const res = await app.request("/v1/org/policy/publish", {
      ...authed,
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ generation: 1, ruleCount: 1 });
    expect(calls.publish).toBe(1);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { oldKeyToken } from "../testing/old-key";

// POST /v1/policy/always-allow: the HTTP contract (auth, body validation, the
// error envelope, the service wiring). The service is mocked; its laws live
// in always-allow-service.pg.test.ts.

// An old organization key, stored the only way one is: by its hash.
const ORG_KEY = oldKeyToken("d3", "organization");

await vi.hoisted(async () => {
  // A key is found by its hash, and a hash needs the pepper. A test value,
  // in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
  // With the default access check, an active member is the
  // owner, so the org key passes its re-check.
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(false);
});

const service = vi.hoisted(() => ({
  alwaysAllowApprovals: vi.fn(),
}));

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    managingKey: {
      // Sign-in asks by the token's hash.
      findFirst: async ({
        where,
      }: {
        where: { secretHash: { in: string[] } };
      }) => {
        const { hashCredential } = await import("../lib/credentials");
        const secretHash = hashCredential(ORG_KEY);
        return where.secretHash.in.includes(secretHash)
          ? {
              id: "key-1",
              organizationId: "org-1",
              userId: "user-1",
              secretHash,
              permissions: ["manage", "approve"],
              legacyWorkspaceId: null,
              createdVia: "migrated",
              expiresAt: null,
              revokedAt: null,
            }
          : null;
      },
      // Sign-in notes the key's last use.
      updateMany: async () => ({ count: 0 }),
    },
    user: { findUnique: async () => ({ email: "admin@example.com" }) },
    // The default access check asks for an active membership.
    organizationMember: {
      findFirst: async () => ({ userId: "user-1" }),
    },
    workspace: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        where.id === "p1" ? { id: "p1", organizationId: "org-1" } : null,
      // The access check asks whether a vault is one person's own.
      findUnique: async () => ({ personalUserId: null }),
    },
  },
}));

vi.mock("../services/always-allow-service", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../services/always-allow-service")
  >()),
  alwaysAllowApprovals: service.alwaysAllowApprovals,
}));

const { createApiApp } = await import("../app");
const { ServiceError } = await import("../services/errors");

const app = createApiApp({ getSession: async () => null });

const post = (body: unknown, headers: Record<string, string> = AUTH) =>
  app.request("/v1/policy/always-allow", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

const AUTH = {
  authorization: `Bearer ${ORG_KEY}`,
  "x-workspace-id": "p1",
};

beforeEach(() => {
  service.alwaysAllowApprovals.mockReset();
});

describe("POST /v1/policy/always-allow", () => {
  it("decides for the caller, fenced to the caller's workspace, and hands the service no key", async () => {
    service.alwaysAllowApprovals.mockResolvedValue({
      decided: ["ap-1"],
      alreadySettled: [],
      failed: [],
    });
    const res = await post({ approvalIds: ["ap-1"] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      decided: ["ap-1"],
      alreadySettled: [],
      failed: [],
    });
    // Exactly these fields: who asks, where, and for which requests.
    expect(service.alwaysAllowApprovals).toHaveBeenCalledTimes(1);
    expect(service.alwaysAllowApprovals).toHaveBeenCalledWith({
      workspaceId: "p1",
      organizationId: "org-1",
      userId: "user-1",
      userEmail: "admin@example.com",
      approvalIds: ["ap-1"],
    });
  });

  it("401s without credentials, deciding nothing", async () => {
    const res = await post({ approvalIds: ["ap-1"] }, {});
    expect(res.status).toBe(401);
    expect(service.alwaysAllowApprovals).not.toHaveBeenCalled();
  });

  it.each([
    ["no ids", { approvalIds: [] }],
    [
      "too many ids",
      { approvalIds: Array.from({ length: 26 }, (_, i) => `a${i}`) },
    ],
    ["an unknown field", { approvalIds: ["ap-1"], rule: "allow-all" }],
    ["no body", null],
  ])("422s %s", async (_l, body) => {
    expect((await post(body)).status).toBe(422);
    expect(service.alwaysAllowApprovals).not.toHaveBeenCalled();
  });

  it("answers a refusal in the standard error envelope, with the service's words", async () => {
    service.alwaysAllowApprovals.mockRejectedValue(
      new ServiceError(
        "UNPROCESSABLE",
        "Always allow isn't offered for this request. Allow it once instead.",
      ),
    );
    const res = await post({ approvalIds: ["ap-1"] });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: {
        message:
          "Always allow isn't offered for this request. Allow it once instead.",
        type: "validation_error",
      },
    });
  });
});

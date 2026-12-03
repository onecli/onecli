import { describe, expect, it, vi } from "vitest";
import { oldKeyToken } from "../testing/old-key";

// The identity routes' auth posture: GET /user must work without a workspace
// header. `onecli auth login` verifies keys through it, and an ORG key
// carries no workspace of its own (the regression read every org key as
// invalid). The two old api-key sub-routes answer 410 with or without one.
//
// Deliberately NOT pinning an edition: this runs under CI's cloud edition,
// the edition the bug lived in and where `onecli auth login`
// with an org key matters. Org-key auth asks the access check whether the
// key's person is still an admin (api-key.ts), so the test passes a check
// that answers yes. Without it the org key would 401 there, masking
// whether the requireWorkspace fix works at all.

// An old organization key, stored the only way one is: by its hash.
const ORG_KEY = oldKeyToken("d1", "organization");
const UNKNOWN_KEY = oldKeyToken("d2", "organization");

vi.hoisted(() => {
  // A key is found by its hash, and a hash needs the pepper. A test value,
  // in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
});

const services = vi.hoisted(() => ({
  getUser: vi.fn(async () => ({
    email: "admin@example.com",
    name: "Admin",
  })),
  auditCreate: vi.fn(async () => ({})),
  // The caller's moved key row, as the routes' own check reads it. It is
  // not there unless a test says so.
  movedKey: vi.fn<(args: unknown) => Promise<{ id: string } | null>>(
    async () => null,
  ),
  // Every new key row: the routes must make none.
  keyCreate: vi.fn(async () => ({})),
}));

interface KeyWhere {
  secretHash?: { in: string[] };
}

vi.mock("@onecli/db", async () => {
  const { auditRawAsCreate, mockTransaction } =
    await import("../testing/audit-raw-mock");
  const mock = {
    Prisma: {},
    db: {
      managingKey: {
        // Sign-in asks by the token's hash. The routes' own check asks by
        // person and workspace.
        findFirst: async (args: { where: KeyWhere }) => {
          const asked = args.where.secretHash;
          if (!asked) return services.movedKey(args);
          const { hashCredential } = await import("../lib/credentials");
          const secretHash = hashCredential(ORG_KEY);
          return asked.in.includes(secretHash)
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
        create: services.keyCreate,
      },
      user: { findUnique: async () => ({ email: "admin@example.com" }) },
      // The key's person is still a member of the key's organization.
      organizationMember: { findFirst: async () => ({ userId: "user-1" }) },
      // The audit writes are best-effort by contract; give them a real sink so
      // a row a route wrote would be seen.
      auditLog: { create: services.auditCreate },
      $executeRaw: auditRawAsCreate(services.auditCreate),
      // withAuditTx: the callback gets this same mock db as its client.
      $transaction: mockTransaction((): unknown => mock.db),
      // The org key's workspace header resolves only for its own org's "ws-1".
      workspace: {
        findFirst: async ({ where }: { where: { id: string } }) =>
          where.id === "ws-1" ? { id: "ws-1", organizationId: "org-1" } : null,
        // The access check asks whether a vault is one person's own.
        findUnique: async () => ({ personalUserId: null }),
      },
    },
  };
  return mock;
});

vi.mock("../services/user-service", () => ({
  getUser: services.getUser,
  updateProfile: vi.fn(),
}));

const { createApiApp } = await import("../app");
const { fixedAccessCheck } = await import("../testing/fixed-access-check");
const { KEY_MOVED_MESSAGE, KEY_ROUTE_GONE_MESSAGE } =
  await import("../services/moved-key");

const app = createApiApp(
  { getSession: async () => null },
  // The key's person is still an owner: the org-key re-check passes.
  { accessCheck: fixedAccessCheck("owner") },
);

const AUTH = { Authorization: `Bearer ${ORG_KEY}` };
const WS = { ...AUTH, "X-Workspace-Id": "ws-1" };

const clear = () => {
  services.auditCreate.mockClear();
  services.keyCreate.mockClear();
  services.movedKey.mockClear();
};

/** The answer's text, and the message of its error body. */
const refusalOf = async (
  res: Response,
): Promise<{ text: string; message: string }> => {
  const text = await res.text();
  const body: unknown = JSON.parse(text);
  if (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof body.error === "object" &&
    body.error !== null &&
    "message" in body.error &&
    typeof body.error.message === "string"
  ) {
    return { text, message: body.error.message };
  }
  throw new Error("not an error body");
};

describe("GET /v1/user auth posture", () => {
  it("answers an org key WITHOUT a workspace header (the auth login path)", async () => {
    const res = await app.request("/v1/user", { headers: AUTH });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ email: "admin@example.com" });
  });

  it("still rejects an unknown key outright", async () => {
    const res = await app.request("/v1/user", {
      headers: { Authorization: `Bearer ${UNKNOWN_KEY}` },
    });
    expect(res.status).toBe(401);
  });

  it("rejects an oc_ bearer that has not the old key's shape", async () => {
    const res = await app.request("/v1/user", {
      headers: { Authorization: "Bearer oc_org_nope" },
    });
    expect(res.status).toBe(401);
  });
});

describe("the old key routes answer 410 and write nothing", () => {
  const routes = [
    ["GET", "/v1/user/api-key"],
    ["POST", "/v1/user/api-key/regenerate"],
  ] as const;

  it.each(routes)(
    "%s %s with no workspace named: 410 with the way forward",
    async (method, path) => {
      clear();
      const res = await app.request(path, { method, headers: AUTH });
      expect(res.status).toBe(410);
      const { text, message } = await refusalOf(res);
      expect(message).toBe(KEY_ROUTE_GONE_MESSAGE);
      expect(text).not.toContain("apiKey");
      // No workspace, so no key row is looked for.
      expect(services.movedKey).not.toHaveBeenCalled();
      expect(services.keyCreate).not.toHaveBeenCalled();
      expect(services.auditCreate).not.toHaveBeenCalled();
    },
  );

  it.each(routes)(
    "%s %s for a caller with no old key in the workspace: 410 with the way forward",
    async (method, path) => {
      clear();
      const res = await app.request(path, { method, headers: WS });
      expect(res.status).toBe(410);
      const { text, message } = await refusalOf(res);
      expect(message).toBe(KEY_ROUTE_GONE_MESSAGE);
      expect(message).toContain("Settings > API keys");
      expect(message).toContain("POST /v2/keys");
      expect(text).not.toContain("apiKey");
      expect(services.keyCreate).not.toHaveBeenCalled();
      expect(services.auditCreate).not.toHaveBeenCalled();
    },
  );
});

describe("the old key routes where the caller's key is stored hashed", () => {
  it("reading answers 410 with the way forward and makes no key", async () => {
    clear();
    services.movedKey.mockResolvedValueOnce({ id: "moved-1" });
    const res = await app.request("/v1/user/api-key", { headers: WS });
    expect(res.status).toBe(410);
    const { text, message } = await refusalOf(res);
    expect(message).toBe(KEY_MOVED_MESSAGE);
    expect(message).toContain("It keeps working.");
    expect(message).toContain("Settings > API keys");
    expect(message).toContain("POST /v2/keys");
    expect(message).toContain("Revoke a key");
    expect(text).not.toContain("apiKey");
    expect(services.keyCreate).not.toHaveBeenCalled();
    expect(services.auditCreate).not.toHaveBeenCalled();
  });

  it("replacing answers 410, writes no key and no audit row", async () => {
    clear();
    services.movedKey.mockResolvedValueOnce({ id: "moved-1" });
    const res = await app.request("/v1/user/api-key/regenerate", {
      method: "POST",
      headers: WS,
    });
    expect(res.status).toBe(410);
    const { message } = await refusalOf(res);
    expect(message).toBe(KEY_MOVED_MESSAGE);
    expect(message).toContain("Settings > API keys");
    expect(services.keyCreate).not.toHaveBeenCalled();
    expect(services.auditCreate).not.toHaveBeenCalled();
  });

  it("asks for the caller's own rows in the named workspace only", async () => {
    clear();
    services.movedKey.mockResolvedValueOnce({ id: "moved-1" });
    await app.request("/v1/user/api-key/regenerate", {
      method: "POST",
      headers: WS,
    });
    expect(services.movedKey).toHaveBeenCalledTimes(1);
    expect(services.movedKey).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "user-1",
          createdVia: "migrated",
          legacyWorkspaceId: "ws-1",
          revokedAt: null,
        },
      }),
    );
  });
});

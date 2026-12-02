import { afterEach, describe, expect, it, vi } from "vitest";
import { oldKeyToken } from "../testing/old-key";

// The account-deletion pair on /v1/user answers the PERSON, not a tenant:
//
//   - a session with NO organization at all must reach both (that is the
//     self-host dead end the feature exists for — an org-scoped auth could
//     not even resolve such a session);
//   - an API key — which acts for a workspace or an org — is refused, even
//     a valid one, because a key must never delete the account that owns it;
//   - the build's session policy (a hook that may refuse a session) still
//     applies, exactly as on every other session route;
//   - the service's refusal (an owned org with other members) reaches the
//     wire as the documented 409 envelope, not a 500.

const ORG_KEY_TOKEN = oldKeyToken("55", "organization");

vi.hoisted(() => {
  // A key is found by its hash, and a hash needs the pepper. A test
  // value, in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
});

const state = vi.hoisted(() => ({
  session: null as { id: string; email: string } | null,
  impacts: [] as unknown[],
  deleted: 0,
}));

vi.mock("@onecli/db", async () => {
  const { mockedOldKeys } = await import("../testing/old-key-mock");
  return {
    Prisma: { PrismaClientKnownRequestError: class extends Error {} },
    db: {
      managingKey: mockedOldKeys([
        {
          key: ORG_KEY_TOKEN,
          userId: "user-1",
          organizationId: "org-1",
          workspaceId: null,
        },
      ]),
      user: {
        findUnique: async ({
          where,
        }: {
          where: { externalAuthId?: string; id?: string };
        }) =>
          where.externalAuthId === "ext-1" || where.id === "user-1"
            ? { id: "user-1", email: "person@example.com" }
            : null,
      },
      // The org-less session has no memberships anywhere. The key's person
      // is an active member of the key's organization, asked for by name.
      organizationMember: {
        findFirst: async ({ where }: { where: { organizationId?: string } }) =>
          where.organizationId === "org-1" ? { userId: "user-1" } : null,
      },
    },
  };
});

vi.mock("../services/account-deletion-service", async () => {
  const { ServiceError } = await import("../services/errors");
  return {
    planAccountDeletion: async () => state.impacts,
    deleteAccount: async () => {
      if (state.impacts.length > 0) {
        throw new ServiceError("CONFLICT", "owned org has other members");
      }
      state.deleted += 1;
    },
  };
});

const { createApiApp } = await import("../app");
const { initSessionEnforcer } = await import("../providers");
const { fixedAccessCheck } = await import("../testing/fixed-access-check");

// On the cloud lane the session check is a slot the build fills; this stand-in
// lets every session through, as a build whose check finds nothing to refuse.
const app = createApiApp(
  { getSession: async () => state.session },
  {
    accessCheck: fixedAccessCheck("owner"),
    hooks: { sessionCheck: async () => null },
  },
);

const ORG_KEY = { Authorization: `Bearer ${ORG_KEY_TOKEN}` };

afterEach(() => {
  state.session = null;
  state.impacts = [];
  state.deleted = 0;
  initSessionEnforcer(null);
});

describe("GET /v1/user/deletion-impact", () => {
  it("answers an org-less session", async () => {
    state.session = { id: "ext-1", email: "person@example.com" };
    state.impacts = [{ organizationId: "o1", outcome: "leave" }];
    const res = await app.request("/v1/user/deletion-impact");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      organizations: [{ organizationId: "o1", outcome: "leave" }],
    });
  });

  it("refuses a valid API key", async () => {
    const res = await app.request("/v1/user/deletion-impact", {
      headers: ORG_KEY,
    });
    expect(res.status).toBe(401);
  });

  it("401s with no session", async () => {
    const res = await app.request("/v1/user/deletion-impact");
    expect(res.status).toBe(401);
  });

  it("honors the edition's session enforcer", async () => {
    state.session = { id: "ext-1", email: "person@example.com" };
    initSessionEnforcer(async () => ({
      error: "Session refused by policy",
      code: "session_refused",
    }));
    const res = await app.request("/v1/user/deletion-impact");
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      error: { code: "session_refused", message: "Session refused by policy" },
    });
  });
});

describe("DELETE /v1/user", () => {
  it("deletes the account of an org-less session with 204", async () => {
    state.session = { id: "ext-1", email: "person@example.com" };
    const res = await app.request("/v1/user", { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(state.deleted).toBe(1);
  });

  it("surfaces the service's refusal as the 409 envelope", async () => {
    state.session = { id: "ext-1", email: "person@example.com" };
    state.impacts = [{ organizationId: "o1", outcome: "blocked" }];
    const res = await app.request("/v1/user", { method: "DELETE" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: {
        message: "owned org has other members",
        type: "invalid_request_error",
      },
    });
    expect(state.deleted).toBe(0);
  });

  it("refuses a valid API key without touching the account", async () => {
    const res = await app.request("/v1/user", {
      method: "DELETE",
      headers: ORG_KEY,
    });
    expect(res.status).toBe(401);
    expect(state.deleted).toBe(0);
  });

  it("keeps the identity routes on the org-scoped auth (an org key still reads GET /user)", async () => {
    const res = await app.request("/v1/user", { headers: ORG_KEY });
    expect(res.status).toBe(200);
  });
});

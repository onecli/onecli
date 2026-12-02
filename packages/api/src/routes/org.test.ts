import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import type { ApiEnv } from "../types";
import { allowColdImport } from "../testing/cold-import";
import { oldKeyToken } from "../testing/old-key";

// `beforeAll` loads the whole app.
allowColdImport();

/**
 * GET /v1/org — the current-org read the create door rides.
 *
 * Three properties: the response carries exactly the org object and nothing
 * else; the org is resolved from the membership-fenced auth context, never
 * from input; and the `role: "member"` fence re-checks an API key's user
 * still holds an ACTIVE membership — a departed member's key reads nothing.
 */

const ORG = "org-1";
const ORG_KEY = oldKeyToken("45", "organization");

// With the default access check, an active member is the
// owner of the organization, and a person who left has no standing.
await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(false);
  process.env.SECRET_ENCRYPTION_KEY = "test-secret";
  process.env.OAUTH_STATE_SECRET = "test-secret";
  // A key is found by its hash, and a hash needs the pepper. A test
  // value, in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
});

const state = vi.hoisted(() => ({
  membershipActive: true,
  orgQueries: [] as { id?: string }[],
}));

vi.mock("@onecli/db", async () => {
  const { mockedOldKeys } = await import("../testing/old-key-mock");
  return {
    db: {
      managingKey: mockedOldKeys([
        {
          key: ORG_KEY,
          userId: "user-1",
          organizationId: ORG,
          workspaceId: null,
        },
      ]),
      user: {
        findUnique: async () => ({ id: "user-1", email: "admin@example.com" }),
      },
      organizationMember: {
        findFirst: async () =>
          state.membershipActive ? { userId: "user-1" } : null,
      },
      organization: {
        findUnique: async ({ where }: { where: { id: string } }) => {
          state.orgQueries.push(where);
          return where.id === ORG
            ? {
                id: ORG,
                name: "Acme",
                slug: "acme",
              }
            : null;
        },
      },
    },
  };
});

let app: Hono<ApiEnv>;

beforeAll(async () => {
  const { createApiApp } = await import("../app");
  app = createApiApp({ getSession: async () => null });
});

beforeEach(() => {
  state.membershipActive = true;
  state.orgQueries = [];
});

const authed = { headers: { Authorization: `Bearer ${ORG_KEY}` } };

describe("GET /v1/org", () => {
  it("returns EXACTLY the org object", async () => {
    const res = await app.request("/v1/org", authed);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    // The exact-key pin (the instance.test.ts convention): a new field must
    // be added here deliberately, and a leaked column fails loudly.
    expect(Object.keys(body).sort()).toEqual(["id", "name", "slug"]);
    expect(body).toEqual({ id: ORG, name: "Acme", slug: "acme" });
  });

  it("resolves the org from the KEY's auth context, never from input", async () => {
    // A crafted header must not steer the read — the query's id is the key
    // row's org, by construction.
    await app.request("/v1/org", {
      headers: { ...authed.headers, "x-organization-id": "org-evil" },
    });
    expect(state.orgQueries).toEqual([{ id: ORG }]);
  });

  it("401s an anonymous caller", async () => {
    const res = await app.request("/v1/org");
    expect(res.status).toBe(401);
  });

  it("refuses a departed member's still-live API key", async () => {
    // The key stops with its person: the access check gives them no
    // standing, so the key no longer authenticates at all.
    state.membershipActive = false;
    const res = await app.request("/v1/org", authed);
    expect(res.status).toBe(401);
    // And the org row was never read.
    expect(state.orgQueries).toEqual([]);
  });
});

describe("GET /v1/org/membership", () => {
  // Display-only signal for admin UI. With the default access check every
  // active member is the owner, the same answer the admin routes get from
  // it. Real roles are the private check's own suite.
  it("answers exactly { isAdmin }, true for an active member", async () => {
    const res = await app.request("/v1/org/membership", authed);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isAdmin: true });
  });

  it("401s an anonymous caller and a departed member's key", async () => {
    expect((await app.request("/v1/org/membership")).status).toBe(401);
    state.membershipActive = false;
    expect((await app.request("/v1/org/membership", authed)).status).toBe(401);
  });
});

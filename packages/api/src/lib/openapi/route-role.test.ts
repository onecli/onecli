import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiEnv } from "../../types";
import type { Hono } from "hono";

// `v2Route({ role })`: the least standing a `user` route asks for. The
// wrapper passes it to the shared `auth()` on every `user` route, so a route
// cannot forget it, and the answer comes from the access check.
await vi.hoisted(async () => {
  (await import("../../testing/build-capabilities")).installTestCapabilities(
    false,
  );
  process.env.SECRET_ENCRYPTION_KEY = "test-secret";
});

const USER = "user-1";
const ORG = "org-1";

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    apiKey: { findUnique: async () => null },
    user: {
      findUnique: async ({ select }: { select?: Record<string, unknown> }) =>
        select?.organizationMemberships
          ? { organizationMemberships: [{ organizationId: ORG }] }
          : { id: USER, email: "owner@example.test" },
    },
    organizationMember: { findFirst: async () => ({ organizationId: ORG }) },
    workspace: {
      findFirst: async () => ({ id: "ws-1", organizationId: ORG }),
      findUnique: async () => ({ organizationId: ORG }),
    },
  },
}));

import { errorBodySchema } from "./errors";
import { createV2Router, v2Route } from "./route";
import { initSession } from "../../providers/session";
import { initAccessCheck } from "../../providers/access-check";
import type { AccessCheck } from "../../providers/access-check";
import type { OrgRole } from "../../providers";
import { fixedAccessCheck } from "../../testing/fixed-access-check";

const ok = { 200: { description: "Ok." } };
const AUTH = { requireWorkspace: false } as const;

const makeApp = (): Hono<ApiEnv> => {
  const v2 = createV2Router();
  const add = (path: string, role?: OrgRole) =>
    v2.openapi(
      v2Route({
        method: "get",
        path,
        auth: "user",
        authOptions: AUTH,
        ...(role ? { role } : {}),
        responses: ok,
      }),
      (c) => c.json({ role: c.get("auth").role ?? null }, 200),
    );
  add("/plain");
  add("/admin-only", "admin");
  add("/owner-only", "owner");
  // A route an agent session or a person may call: a person on it (no
  // session token sent) takes the `user` path, with the same default minimum.
  v2.openapi(
    v2Route({
      method: "get",
      path: "/session-or-person",
      auth: "agentSessionOrUser",
      authOptions: AUTH,
      responses: ok,
    }),
    (c) => c.json({ role: c.get("auth").role ?? null }, 200),
  );
  return v2;
};

const codeOf = async (res: Response) =>
  errorBodySchema.parse(await res.json()).error.code;

describe("v2Route role", () => {
  let app: Hono<ApiEnv>;

  beforeEach(() => {
    initSession({
      getSession: async () => ({ id: "sub-1", email: "owner@example.test" }),
    });
    app = makeApp();
  });

  afterEach(() => {
    initAccessCheck(null);
  });

  it("a member reaches a route that names no minimum, and no higher one", async () => {
    initAccessCheck(fixedAccessCheck("member"));
    const plain = await app.request("/plain");
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual({ role: "member" });

    const admin = await app.request("/admin-only");
    expect(admin.status).toBe(403);
    expect(await codeOf(admin)).toBe("forbidden");
    const owner = await app.request("/owner-only");
    expect(owner.status).toBe(403);
    expect(await codeOf(owner)).toBe("forbidden");
  });

  it("an admin reaches the admin route and not the owner route", async () => {
    initAccessCheck(fixedAccessCheck("admin"));
    expect((await app.request("/admin-only")).status).toBe(200);
    const owner = await app.request("/owner-only");
    expect(owner.status).toBe(403);
    expect(await codeOf(owner)).toBe("forbidden");
  });

  it("an owner reaches all three", async () => {
    initAccessCheck(fixedAccessCheck("owner"));
    expect((await app.request("/plain")).status).toBe(200);
    expect((await app.request("/admin-only")).status).toBe(200);
    expect((await app.request("/owner-only")).status).toBe(200);
  });

  it("a person with no standing reaches none, not even the default", async () => {
    // The default minimum is what makes this refuse: a `user` route with no
    // `role` still asks the access check.
    initAccessCheck(fixedAccessCheck(null));
    for (const path of [
      "/plain",
      "/admin-only",
      "/owner-only",
      "/session-or-person",
    ]) {
      const res = await app.request(path);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe("forbidden");
    }
  });

  it("a person on a route a session may also call is asked for the default minimum", async () => {
    initAccessCheck(fixedAccessCheck("member"));
    const res = await app.request("/session-or-person");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ role: "member" });
  });

  it("asks for the organization of the caller's own credential", async () => {
    const asked: [string, string][] = [];
    const check: AccessCheck = {
      roleOf: async (userId, organizationId) => {
        asked.push([userId, organizationId]);
        return "admin";
      },
      canUseVault: async () => true,
      anotherOwnerOf: async () => null,
      seesOrgRules: async () => false,
    };
    initAccessCheck(check);
    // A header naming another organization does not resolve: the person is
    // a member of ORG only, so the answer is for ORG or there is none.
    const res = await app.request("/admin-only", {
      headers: { "x-organization-id": ORG },
    });
    expect(res.status).toBe(200);
    expect(asked).toEqual([[USER, ORG]]);
  });

  it("on the default check the one person is the owner", async () => {
    const res = await app.request("/owner-only");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ role: "owner" });
  });

  it("refuses to build a route that names a role without auth user", () => {
    const base = { method: "get", path: "/x", responses: ok } as const;
    expect(() => v2Route({ ...base, auth: "none", role: "admin" })).toThrow(
      /role needs auth "user"/,
    );
    for (const auth of ["agentSession", "agentSessionOrUser"] as const) {
      expect(() => v2Route({ ...base, auth, role: "admin" })).toThrow(
        /role needs auth "user"/,
      );
    }
  });
});

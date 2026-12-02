import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ApiEnv } from "../types";

// The auth middleware bridges scope carried in the query string
// (_token/_workspace/_org) into the request headers so browser navigations that
// can't set headers — the app-connect → GET /v1/apps/:provider/authorize
// redirect — still resolve the right workspace. The regression these guard: with
// local auth the session is ambient (no _token JWT), so before the fix the
// _workspace param was ignored and the authorize fell back to the user's default
// workspace.
const keys = await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(false);
  // A key is found by its hash, and a hash needs the pepper. A test
  // value, in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
  // Made here, so the database stand-in below can read it: it is built
  // before the rest of this file runs.
  const { oldKeyToken } = await import("../testing/old-key");
  return { org: oldKeyToken("58", "organization") };
});

const USER = "user-1";
const ORG = "org-1";
const TARGET_WORKSPACE = "proj-target";
const DEFAULT_WORKSPACE = "proj-default";

// Togglable membership: the gate tests plant a NON-member to prove that a
// person with no membership is refused by the default access check too.
const membership = vi.hoisted(() => ({ active: true }));

vi.mock("@onecli/db", async () => {
  const { mockedOldKeys } = await import("../testing/old-key-mock");
  return {
    Prisma: {},
    db: {
      managingKey: mockedOldKeys([
        {
          key: keys.org,
          userId: "user-1",
          organizationId: "org-1",
          workspaceId: null,
        },
      ]),
      user: {
        findUnique: async ({ select }: { select?: Record<string, unknown> }) =>
          select?.organizationMemberships
            ? {
                organizationMemberships: membership.active
                  ? [{ organizationId: ORG }]
                  : [],
              }
            : { id: USER, email: "owner@example.test" },
      },
      organizationMember: {
        findFirst: async () =>
          membership.active ? { organizationId: ORG } : null,
        // The default-workspace fallback reads the role when the person's own
        // workspace is refused, to look for another one they can use.
        findUnique: async () =>
          membership.active ? { role: "member", status: "active" } : null,
      },
      workspace: {
        // Header path (resolveWorkspaceId) queries by id; the default-workspace
        // fallback (findUserDefaultWorkspace) queries by createdByUserId.
        findFirst: async ({ where }: { where: { id?: string } }) =>
          where?.id
            ? { id: where.id, organizationId: ORG, createdByUserId: USER }
            : { id: DEFAULT_WORKSPACE, organizationId: ORG },
        findUnique: async () => ({ organizationId: ORG }),
      },
    },
  };
});

import { auth } from "./auth";
import { initSession } from "../providers/session";
import { requestOrg } from "../lib/request-log";
import { initSessionEnforcer } from "../providers/session-enforcer";
import { initAccessCheck } from "../providers/access-check";
import { fixedAccessCheck } from "../testing/fixed-access-check";

const makeApp = () => {
  const app = new Hono<ApiEnv>();
  app.get("/echo", auth({ requireWorkspace: false }), (c) =>
    c.json({ workspaceId: c.get("auth").workspaceId }),
  );
  return app;
};

describe("auth middleware — scope query-param bridge", () => {
  describe("ambient session (OSS local auth, no _token)", () => {
    // Mirrors the local-auth session provider: authenticated regardless of the
    // request (it reads the ambient Next.js session, not the passed request).
    beforeEach(() =>
      initSession({
        getSession: async () => ({
          id: "session-sub-1",
          email: "owner@example.test",
        }),
      }),
    );

    it("bridges ?_workspace into the workspace scope", async () => {
      const res = await makeApp().request(
        `/echo?_workspace=${TARGET_WORKSPACE}`,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ workspaceId: TARGET_WORKSPACE });
    });

    it("falls back to the default workspace without ?_workspace", async () => {
      const res = await makeApp().request("/echo");
      expect(await res.json()).toEqual({ workspaceId: DEFAULT_WORKSPACE });
    });

    it("does not let ?_workspace override a real x-workspace-id header", async () => {
      const res = await makeApp().request("/echo?_workspace=proj-evil", {
        headers: { "x-workspace-id": TARGET_WORKSPACE },
      });
      expect(await res.json()).toEqual({ workspaceId: TARGET_WORKSPACE });
    });

    it("degrades a malformed scope param to the default (no 500)", async () => {
      // A non-Latin1 value (emoji, %F0%9F%98%80) makes Headers.set throw; the
      // bridge must swallow it and authenticate as if the param were absent,
      // not surface a 500.
      const res = await makeApp().request("/echo?_workspace=%F0%9F%98%80");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ workspaceId: DEFAULT_WORKSPACE });
    });
  });

  describe("query-token session (cloud browser navigation)", () => {
    // Mirrors a header-reading (JWT) provider: authenticated only when the
    // bridged Authorization is present — proving _token → Authorization works.
    beforeEach(() =>
      initSession({
        getSession: async (req) =>
          req.headers.get("authorization") === "Bearer jwt-123"
            ? { id: "cloud-user", email: "u@example.com" }
            : null,
      }),
    );

    it("bridges ?_token into Authorization and ?_workspace into the scope", async () => {
      const res = await makeApp().request(
        `/echo?_token=jwt-123&_workspace=${TARGET_WORKSPACE}`,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ workspaceId: TARGET_WORKSPACE });
    });

    it("rejects when no _token and no session", async () => {
      const res = await makeApp().request(
        `/echo?_workspace=${TARGET_WORKSPACE}`,
      );
      expect(res.status).toBe(401);
    });
  });
});

describe("auth middleware — session-enforcer denial", () => {
  beforeEach(() => {
    initSession({
      getSession: async () => ({
        id: "session-sub-1",
        email: "owner@example.test",
      }),
    });
  });

  afterEach(() => {
    initSessionEnforcer(null);
  });

  it("maps an enforcer denial to an explicit 401 with the reason + code", async () => {
    initSessionEnforcer(async () => ({
      error: "Your organization requires single sign-on.",
      code: "sso_required",
    }));

    const res = await makeApp().request("/echo");
    expect(res.status).toBe(401);
    const body = (await res.json()) as {
      error: { message: string; type: string; code?: string };
    };
    expect(body.error.code).toBe("sso_required");
    expect(body.error.message).toContain("single sign-on");
    expect(body.error.type).toBe("authentication_error");
  });

  it("an allowing enforcer authenticates normally", async () => {
    initSessionEnforcer(async () => null);
    const res = await makeApp().request("/echo");
    expect(res.status).toBe(200);
  });

  it("records the organization for the request log", async () => {
    const request = new Request("http://localhost/echo");
    const res = await makeApp().fetch(request);
    expect(res.status).toBe(200);
    expect(requestOrg(request)).toBe(ORG);
  });
});

describe("auth middleware — role gate", () => {
  const makeAdminApp = () => {
    const app = new Hono<ApiEnv>();
    app.get("/admin", auth({ requireWorkspace: false, role: "admin" }), (c) =>
      c.json({ role: c.get("auth").role ?? null }),
    );
    return app;
  };

  beforeEach(() => {
    initSession({
      getSession: async () => ({
        id: "session-sub-1",
        email: "owner@example.test",
      }),
    });
  });

  afterEach(() => {
    initAccessCheck(null);
    membership.active = true;
  });

  // The first four run on the default access check: a person is the owner
  // of their own organization, and anyone else has no standing.
  it("default: a caller with NO active membership never reaches the gate", async () => {
    // The planted negative control: org resolution itself (the
    // active-membership fences in resolve.ts) refuses an outsider first,
    // with or without an explicit x-organization-id.
    membership.active = false;

    const headerless = await makeAdminApp().request("/admin");
    expect(headerless.status).toBe(401);

    const withHeader = await makeAdminApp().request("/admin", {
      headers: { "x-organization-id": ORG },
    });
    expect(withHeader.status).toBe(401);
  });

  it("default: an ORG KEY whose holder left the org stops working", async () => {
    // A key carries its org from the KEY row, not from a membership-fenced
    // resolution. The key's own re-check asks the access check, which has
    // no standing for a departed holder, so the key no longer signs in.
    membership.active = false;

    const res = await makeAdminApp().request("/admin", {
      headers: { authorization: `Bearer ${keys.org}` },
    });
    expect(res.status).toBe(401);
  });

  it("default: an ORG KEY with an active holder passes", async () => {
    const res = await makeAdminApp().request("/admin", {
      headers: { authorization: `Bearer ${keys.org}` },
    });
    expect(res.status).toBe(200);
  });

  it("default: an active member is the owner and passes an admin gate", async () => {
    const res = await makeAdminApp().request("/admin");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ role: "owner" });
  });

  it("a check with no standing for the caller refuses at the gate", async () => {
    // The session resolved (the membership row exists), but the access
    // check answers no standing: the gate refuses, it never lets through.
    initAccessCheck(fixedAccessCheck(null));
    const res = await makeAdminApp().request("/admin");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: {
        message: "Not a member of this organization",
        type: "authentication_error",
      },
    });
  });

  it("a member below the threshold is refused", async () => {
    initAccessCheck(fixedAccessCheck("member"));
    const res = await makeAdminApp().request("/admin");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: {
        message: "Insufficient permissions",
        type: "authentication_error",
      },
    });
  });

  it("an admin passes and the role lands on the auth context", async () => {
    initAccessCheck(fixedAccessCheck("admin"));
    const res = await makeAdminApp().request("/admin");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ role: "admin" });
  });

  it("an admin does not pass an owner gate", async () => {
    initAccessCheck(fixedAccessCheck("admin"));
    const app = new Hono<ApiEnv>();
    app.get("/owner", auth({ requireWorkspace: false, role: "owner" }), (c) =>
      c.json({ ok: true }),
    );
    expect((await app.request("/owner")).status).toBe(403);
    initAccessCheck(fixedAccessCheck("owner"));
    expect((await app.request("/owner")).status).toBe(200);
  });
});

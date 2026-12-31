import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ApiEnv } from "../types";

// Strict API-key mode (the default in EVERY edition): an `oc_` bearer commits
// to API-key auth instead of falling through to session auth. The regression
// these guard: with local auth the session is ambient (local admin), so an org
// key that failed key auth — e.g. no X-Workspace-Id header — silently resolved
// to the user's DEFAULT workspace. Pin onprem so the ambient-session fallthrough
// is actually reachable (and the default access check reads an active member
// as the owner, so the org key passes its role re-check).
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
  // Made here, so the database stand-in below can read them: it is built
  // before the rest of this file runs.
  const { oldKeyToken } = await import("../testing/old-key");
  return {
    org: oldKeyToken("51", "organization"),
    workspace: oldKeyToken("52"),
    // Right shape, but no row holds them.
    orgWithNoRow: oldKeyToken("59", "organization"),
    workspaceWithNoRow: oldKeyToken("5a"),
  };
});

const USER = "user-1";
const ORG = "org-1";
const TARGET_WORKSPACE = "proj-target";
const DEFAULT_WORKSPACE = "proj-default";
const ORG_KEY = keys.org;
// A workspace key (oc_, not oc_org_) authenticates to its own workspace.
const WORKSPACE_USER_KEY = keys.workspace;

vi.mock("../services/agent-session-auth", () => ({
  authenticateAgentSession: async (token: string) =>
    token === LIVE_AGENT
      ? {
          sessionId: "session-1",
          tokenId: "a".repeat(12),
          organizationId: ORG,
          vaultId: TARGET_WORKSPACE,
          expiresAt: null,
        }
      : null,
}));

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
        {
          key: keys.workspace,
          userId: "user-1",
          organizationId: "org-1",
          workspaceId: "proj-target",
        },
      ]),
      user: {
        findUnique: async ({ select }: { select?: Record<string, unknown> }) =>
          select?.organizationMemberships
            ? { organizationMemberships: [{ organizationId: ORG }] }
            : { id: USER, email: "owner@example.test" },
      },
      organizationMember: {
        findFirst: async () => ({ organizationId: ORG }),
      },
      workspace: {
        // Org-key path verifies the header workspace belongs to the key's org
        // (findFirst by id+org); the ambient default fallback queries without id.
        findFirst: async ({ where }: { where: { id?: string } }) =>
          where?.id
            ? where.id === TARGET_WORKSPACE
              ? { id: where.id, organizationId: ORG, createdByUserId: USER }
              : null
            : { id: DEFAULT_WORKSPACE, organizationId: ORG },
        // Workspace-key path resolves the key's own workspace (id + org).
        findUnique: async () => ({ id: TARGET_WORKSPACE, organizationId: ORG }),
      },
    },
  };
});

import { auth, personAuth } from "./auth";
import { skillRoutes } from "../routes/skill";
import { initSession, initStrictApiKeyAuth } from "../providers";

// Well formed, so `parseCredential` reads them as an agent session's token.
const LIVE_AGENT = `oc_agent_${"a".repeat(12)}_${"A".repeat(43)}`;
const DEAD_AGENT = `oc_agent_${"b".repeat(12)}_${"B".repeat(43)}`;

const makeApp = () => {
  const app = new Hono<ApiEnv>();
  app.get("/scoped", auth(), (c) =>
    c.json({ workspaceId: c.get("auth").workspaceId }),
  );
  app.get("/org-level", auth({ requireWorkspace: false }), (c) =>
    c.json({ workspaceId: c.get("auth").workspaceId ?? null }),
  );
  app.get("/person", personAuth(), (c) => c.json({ ok: true }));
  return app;
};

const bearer = (token: string) => ({
  headers: { authorization: `Bearer ${token}` },
});

describe("auth middleware — strict API-key mode", () => {
  beforeEach(() => {
    // Ambient local session, like OSS local auth: authenticated
    // regardless of the request.
    initSession({
      getSession: async () => ({
        id: "session-sub-1",
        email: "owner@example.test",
      }),
    });
    initStrictApiKeyAuth(false);
  });

  describe("strict ON (the default in every edition)", () => {
    beforeEach(() => initStrictApiKeyAuth(true));

    it("org key without X-Workspace-Id → 401 naming the header", async () => {
      const res = await makeApp().request("/scoped", bearer(ORG_KEY));
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error.message).toBe(
        "X-Workspace-Id (formerly X-Project-Id) header is required",
      );
    });

    it("unknown oc_ key → 401 generic (never the header hint)", async () => {
      const res = await makeApp().request("/scoped", bearer("oc_org_revoked"));
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error.message).toBe("Invalid API key or token.");
    });

    it("a well-shaped old key that no row holds → 401 generic, refused by the lookup", async () => {
      for (const token of [keys.orgWithNoRow, keys.workspaceWithNoRow]) {
        for (const path of ["/scoped", "/org-level"]) {
          const res = await makeApp().request(path, {
            headers: {
              authorization: `Bearer ${token}`,
              "x-workspace-id": TARGET_WORKSPACE,
            },
          });
          expect({ path, status: res.status }).toEqual({ path, status: 401 });
          const body = await res.json();
          expect(body.error.message).toBe("Invalid API key or token.");
        }
      }
    });

    it("a live agent session token → 403 person_required on every person route, naming nothing", async () => {
      for (const path of ["/scoped", "/org-level", "/person"]) {
        const res = await makeApp().request(path, bearer(LIVE_AGENT));
        expect({ path, status: res.status }).toEqual({ path, status: 403 });
        expect(await res.json()).toEqual({
          error: {
            message: "This call is for a person, not an agent.",
            type: "authentication_error",
            code: "person_required",
          },
        });
      }
    });

    it("an agent session token that does not check out → 401, never the 403", async () => {
      for (const path of ["/scoped", "/org-level", "/person"]) {
        const res = await makeApp().request(path, bearer(DEAD_AGENT));
        expect({ path, status: res.status }).toEqual({ path, status: 401 });
        const body = await res.json();
        expect(body.error.message).toBe("Invalid API key or token.");
      }
    });

    it("org key with a valid X-Workspace-Id resolves that workspace", async () => {
      const res = await makeApp().request("/scoped", {
        headers: {
          authorization: `Bearer ${ORG_KEY}`,
          "x-workspace-id": TARGET_WORKSPACE,
        },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ workspaceId: TARGET_WORKSPACE });
    });

    it("org key with a workspace outside the org → 401", async () => {
      const res = await makeApp().request("/scoped", {
        headers: {
          authorization: `Bearer ${ORG_KEY}`,
          "x-workspace-id": "proj-other-org",
        },
      });
      expect(res.status).toBe(401);
    });

    it("org key on a requireWorkspace:false route succeeds without a header", async () => {
      const res = await makeApp().request("/org-level", bearer(ORG_KEY));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ workspaceId: null });
    });

    it("no bearer at all → ambient session still works", async () => {
      const res = await makeApp().request("/scoped");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ workspaceId: DEFAULT_WORKSPACE });
    });

    it("a non-oc_ bearer still falls through to session auth", async () => {
      const res = await makeApp().request("/scoped", bearer("some-jwt"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ workspaceId: DEFAULT_WORKSPACE });
    });

    it("a key with its scheme in lower case is read as a key, never passed over for the session", async () => {
      const lower = (token: string) => ({
        headers: { authorization: `bearer ${token}` },
      });
      const works = await makeApp().request(
        "/scoped",
        lower(WORKSPACE_USER_KEY),
      );
      expect(await works.json()).toEqual({ workspaceId: TARGET_WORKSPACE });
      const unknown = await makeApp().request(
        "/scoped",
        lower(`oc_${"0".repeat(64)}`),
      );
      expect(unknown.status).toBe(401);
    });

    it("a workspace key authenticates to its own workspace", async () => {
      const res = await makeApp().request(
        "/scoped",
        bearer(WORKSPACE_USER_KEY),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ workspaceId: TARGET_WORKSPACE });
    });
  });

  // No edition ships strict OFF any more — this describe pins the legacy
  // fallthrough behind the test seam, i.e. exactly the hazard the strict
  // default closes.
  describe("strict OFF (test seam only) — the legacy fallthrough", () => {
    it("org key without X-Workspace-Id falls through to the ambient session", async () => {
      const res = await makeApp().request("/scoped", bearer(ORG_KEY));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ workspaceId: DEFAULT_WORKSPACE });
    });

    it("unknown oc_ key falls through to the ambient session", async () => {
      const res = await makeApp().request("/scoped", bearer("oc_bogus"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ workspaceId: DEFAULT_WORKSPACE });
    });
  });
});

describe("the shipped default", () => {
  it("is strict in every edition (this file runs pinned to onprem)", async () => {
    // The suite above mutates the module singleton through the seam; a fresh
    // module instance shows what ships.
    vi.resetModules();
    const { getStrictApiKeyAuth } =
      await import("../providers/strict-api-keys");
    expect(getStrictApiKeyAuth()).toBe(true);
  });
});

describe("GET /skill/gateway: the text an agent reads", () => {
  const app = () => new Hono<ApiEnv>().route("/skill", skillRoutes());
  const signedIn = (on: boolean) =>
    initSession({
      getSession: async () =>
        on ? { id: "session-sub-1", email: "owner@example.test" } : null,
    });

  beforeEach(() => {
    initStrictApiKeyAuth(true);
    signedIn(false);
  });

  it("a live agent session's token reads it", async () => {
    const res = await app().request("/skill/gateway", bearer(LIVE_AGENT));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect((await res.text()).length).toBeGreaterThan(100);
  });

  it("a token that does not check out is 401, signed in or not", async () => {
    for (const on of [false, true]) {
      signedIn(on);
      const res = await app().request("/skill/gateway", bearer(DEAD_AGENT));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        error: {
          message: "Invalid API key or token.",
          type: "authentication_error",
        },
      });
    }
  });

  it("a person's key reads it with no workspace header", async () => {
    for (const key of [ORG_KEY, WORKSPACE_USER_KEY]) {
      const res = await app().request("/skill/gateway", bearer(key));
      expect(res.status).toBe(200);
    }
  });

  it("a sign-in reads it, and no credential at all is 401", async () => {
    expect((await app().request("/skill/gateway")).status).toBe(401);
    signedIn(true);
    expect((await app().request("/skill/gateway")).status).toBe(200);
  });

  it("a key no row holds is 401", async () => {
    const res = await app().request(
      "/skill/gateway",
      bearer(keys.orgWithNoRow),
    );
    expect(res.status).toBe(401);
  });
});

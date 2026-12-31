import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "@hono/zod-openapi";
import { Hono } from "hono";
import type { ApiEnv } from "../../types";
import { errorBodySchema } from "./errors";
import { createV2Router, v2AuthDenial, v2Route } from "./route";
import { IDENTITY_PAUSED_MESSAGE } from "../../services/identity-auth";
import { initAuthKeyFailureLimit } from "../../providers/auth-key-failure-limit";
import type { AuthKeyRefusal } from "../../providers/types";
import { initSession } from "../../providers/session";
import { initSessionEnforcer } from "../../providers/session-enforcer";
import { ensureEditionDefaults } from "../../edition-defaults";
import { initAccessCheck } from "../../providers/access-check";
import { membershipAccessCheck } from "../../testing/membership-access-check";

// The shared `auth()` early answers keep their message on `/v2`, and a
// denial code goes into `details`, through a real `v2Route`.

const keys = await vi.hoisted(async () => {
  process.env.SECRET_ENCRYPTION_KEY = "test-secret";
  // A key is found by its hash, and a hash needs the pepper. A test
  // value, in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
  // Made here, so the database stand-in below can read it: it is built
  // before the rest of this file runs.
  const { oldKeyToken } = await import("../../testing/old-key");
  return { org: oldKeyToken("57", "organization") };
});

const ORG_KEY = keys.org;
const USER = { id: "user-1", email: "person@example.com" };
// Well formed, so it parses as an agent session's token. The check is stood in.
const LIVE_AGENT = `oc_agent_${"a".repeat(12)}_${"A".repeat(43)}`;

vi.mock("../../services/agent-session-auth", () => ({
  authenticateAgentSession: async (token: string) =>
    token === LIVE_AGENT
      ? {
          sessionId: "session-1",
          tokenId: "a".repeat(12),
          organizationId: "org-1",
          vaultId: "vault-1",
          expiresAt: null,
        }
      : null,
}));

// Well formed, so each parses as an auth key. The check is stood in.
const authKeyToken = (id: string) =>
  `oc_auth_${id.repeat(12)}_${"A".repeat(43)}`;
const LIVE_AUTH_KEY = authKeyToken("a");
const PAUSED_AUTH_KEY = authKeyToken("b");
const DEAD_AUTH_KEY = authKeyToken("c");
// Its lookup throws, as when the database is down.
const BROKEN_LOOKUP_AUTH_KEY = authKeyToken("d");
const IDENTITY = {
  kind: "machine",
  vaultId: "vault-1",
  identityId: "identity-1",
  authKeyId: "auth-key-1",
  organizationId: "org-1",
  name: "ci-runner",
  permissions: [],
} as const;

const recordAuthKeyUse = vi.hoisted(() => vi.fn());
vi.mock("../../services/identity-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/identity-auth")>()),
  identityKeyStanding: async (token: string) => {
    if (token === BROKEN_LOOKUP_AUTH_KEY) throw new Error("database down");
    return token === LIVE_AUTH_KEY
      ? { is: "works", principal: IDENTITY }
      : token === PAUSED_AUTH_KEY
        ? { is: "paused" }
        : null;
  },
  // The database stand-in has no key tables. Who is counted as used is the
  // question here, the write itself is held by identity-auth.pg.test.ts.
  recordAuthKeyUse,
}));

vi.mock("@onecli/db", async () => {
  const { mockedOldKeys } = await import("../../testing/old-key-mock");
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
        findUnique: async () => ({ id: "user-1", email: "person@example.com" }),
      },
      organizationMember: {
        // The org key's person is an active admin, so the key passes its
        // re-check.
        findFirst: async () => ({ userId: "user-1" }),
        findUnique: async () => ({ role: "admin", status: "active" }),
      },
      workspace: { findFirst: async () => null, findUnique: async () => null },
    },
  };
});

const readError = async (res: Response) =>
  errorBodySchema.parse(await res.json());

describe("/v2 keeps the auth middleware's own message", () => {
  let app: Hono<ApiEnv>;

  beforeAll(() => {
    ensureEditionDefaults();
    // No build hooks here, so the test brings its own access check: the
    // hosted edition has no default and refuses to answer without one.
    initAccessCheck(membershipAccessCheck);
    const v2 = createV2Router();
    v2.openapi(
      v2Route({
        method: "get",
        path: "/private",
        auth: "user",
        responses: { 200: { description: "Ok." } },
      }),
      (c) => c.body(null, 200),
    );
    app = new Hono<ApiEnv>();
    app.route("/v2", v2);
  });

  beforeEach(() => {
    initSession({ getSession: async () => null });
    initSessionEnforcer(null);
  });

  it("keeps the missing workspace header message", async () => {
    const res = await app.request("/v2/private", {
      headers: { authorization: `Bearer ${ORG_KEY}` },
    });
    expect(res.status).toBe(401);
    const body = await readError(res);
    expect(body.error.code).toBe("unauthenticated");
    expect(body.error.message).toBe(
      "X-Workspace-Id (formerly X-Project-Id) header is required",
    );
    expect(body.error.details).toEqual([]);
  });

  it("puts a denied session's code in details", async () => {
    initSession({ getSession: async () => USER });
    initSessionEnforcer(async () => ({
      error: "Sign in with your company account.",
      code: "sign_in_policy",
    }));
    const res = await app.request("/v2/private");
    expect(res.status).toBe(401);
    const body = await readError(res);
    expect(body.error.code).toBe("unauthenticated");
    expect(body.error.message).toBe("Sign in with your company account.");
    expect(body.error.details).toEqual([
      {
        field: "",
        issue: "sign_in_policy",
        message: "Sign in with your company account.",
      },
    ]);
  });

  it("keeps the invalid key message", async () => {
    const res = await app.request("/v2/private", {
      headers: { authorization: "Bearer oc_not_a_key" },
    });
    expect(res.status).toBe(401);
    const body = await readError(res);
    expect(body.error.message).toBe("Invalid API key or token.");
    expect(body.error.details).toEqual([]);
  });

  it("answers a live agent session token 403 forbidden, its code in details", async () => {
    const res = await app.request("/v2/private", {
      headers: { authorization: `Bearer ${LIVE_AGENT}` },
    });
    expect(res.status).toBe(403);
    const body = await readError(res);
    expect(body.error.code).toBe("forbidden");
    expect(body.error.message).toBe("This call is for a person, not an agent.");
    expect(body.error.details).toEqual([
      {
        field: "",
        issue: "person_required",
        message: "This call is for a person, not an agent.",
      },
    ]);
  });
});

describe("/v2 and an identity's auth key", () => {
  let app: Hono<ApiEnv>;
  const call = (path: string, token: string) =>
    app.request(`/v2${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });

  beforeAll(() => {
    ensureEditionDefaults();
    initAccessCheck(membershipAccessCheck);
    const v2 = createV2Router();
    const answers = {
      200: {
        description: "Who called.",
        content: {
          "application/json": {
            schema: z.object({ identityId: z.string().nullable() }),
          },
        },
      },
    };
    v2.openapi(
      v2Route({
        method: "get",
        path: "/person",
        auth: "user",
        responses: answers,
      }),
      (c) => c.json({ identityId: null }, 200),
    );
    v2.openapi(
      v2Route({
        method: "get",
        path: "/identity-only",
        auth: "identity",
        responses: answers,
      }),
      (c) => c.json({ identityId: c.get("identity")?.identityId ?? null }, 200),
    );
    v2.openapi(
      v2Route({
        method: "get",
        path: "/person-or-identity",
        auth: "userOrIdentity",
        authOptions: { requireWorkspace: false },
        responses: answers,
      }),
      // On a route a person may call too, `identity` is unset for them.
      (c) => c.json({ identityId: c.get("identity")?.identityId ?? null }, 200),
    );
    app = new Hono<ApiEnv>();
    app.route("/v2", v2);
  });

  beforeEach(() => {
    initSession({ getSession: async () => null });
    initSessionEnforcer(null);
    initAuthKeyFailureLimit(null);
    recordAuthKeyUse.mockClear();
  });

  it("answers a good auth key on a person's route 403, one message, its code in details", async () => {
    const message =
      "This call is not for an identity. An identity starts agent sessions and nothing else.";
    for (const token of [LIVE_AUTH_KEY, PAUSED_AUTH_KEY]) {
      const res = await call("/person", token);
      expect(res.status).toBe(403);
      const body = await readError(res);
      expect(body.error.code).toBe("forbidden");
      expect(body.error.message).toBe(message);
      expect(body.error.details).toEqual([
        { field: "", issue: "identity_not_allowed", message },
      ]);
    }
    // Refused, so not used: its last use stays as it was.
    expect(recordAuthKeyUse).not.toHaveBeenCalled();
  });

  it("answers a dead auth key on a person's route 401, as any bad key", async () => {
    const res = await call("/person", DEAD_AUTH_KEY);
    expect(res.status).toBe(401);
    const body = await readError(res);
    expect(body.error.message).toBe("Invalid API key or token.");
    expect(body.error.details).toEqual([]);
  });

  it.each(["/identity-only", "/person-or-identity"])(
    "lets a live auth key call %s as its identity",
    async (path) => {
      const res = await call(path, LIVE_AUTH_KEY);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ identityId: IDENTITY.identityId });
      expect(recordAuthKeyUse).toHaveBeenCalledOnce();
      expect(recordAuthKeyUse).toHaveBeenCalledWith(IDENTITY);
    },
  );

  it.each(["/identity-only", "/person-or-identity"])(
    "tells the key of a paused identity so on %s: 403, identity_paused",
    async (path) => {
      const res = await call(path, PAUSED_AUTH_KEY);
      expect(res.status).toBe(403);
      const body = await readError(res);
      expect(body.error.code).toBe("forbidden");
      expect(body.error.details).toEqual([
        {
          field: "",
          issue: "identity_paused",
          message: IDENTITY_PAUSED_MESSAGE,
        },
      ]);
    },
  );

  it("still lets a person's key call a route an identity may call too", async () => {
    const res = await call("/person-or-identity", ORG_KEY);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ identityId: null });
  });

  it("refuses a managing key on an identity's own route", async () => {
    const res = await call("/identity-only", ORG_KEY);
    expect(res.status).toBe(401);
  });

  describe("where the build counts failed tries", () => {
    const limiter = (blocked: boolean, why: AuthKeyRefusal = "failures") => {
      const failed: string[] = [];
      const givenBack: string[] = [];
      initAuthKeyFailureLimit({
        reserve: async (address) =>
          blocked
            ? {
                is: "refused",
                retryAfterSeconds: why === "busy" ? 1 : 60,
                why,
              }
            : {
                is: "reserved",
                settle: async (outcome) => {
                  (outcome.failed ? failed : givenBack).push(address);
                },
              },
      });
      return { failed, givenBack };
    };

    it("gives back the try of a good key, and of a lookup that broke", async () => {
      const { failed, givenBack } = limiter(false);
      expect((await call("/identity-only", LIVE_AUTH_KEY)).status).toBe(200);
      expect(
        (await call("/identity-only", BROKEN_LOOKUP_AUTH_KEY)).status,
      ).toBe(500);
      expect(failed).toEqual([]);
      expect(givenBack).toHaveLength(2);
    });

    it("counts a try that failed, and not one that worked or was paused", async () => {
      const { failed } = limiter(false);
      expect((await call("/identity-only", LIVE_AUTH_KEY)).status).toBe(200);
      expect((await call("/identity-only", PAUSED_AUTH_KEY)).status).toBe(403);
      expect(failed).toEqual([]);
      expect((await call("/identity-only", DEAD_AUTH_KEY)).status).toBe(401);
      expect((await call("/person-or-identity", DEAD_AUTH_KEY)).status).toBe(
        401,
      );
      expect(failed).toHaveLength(2);
    });

    // A person's route tells a good auth key (403) from a bad one (401),
    // so it is a place to guess at keys too.
    it("counts a failed try on a person's route as well, and not a good key's 403", async () => {
      const { failed } = limiter(false);
      expect((await call("/person", LIVE_AUTH_KEY)).status).toBe(403);
      expect((await call("/person", PAUSED_AUTH_KEY)).status).toBe(403);
      expect(failed).toEqual([]);
      expect((await call("/person", DEAD_AUTH_KEY)).status).toBe(401);
      expect(failed).toHaveLength(1);
    });

    it.each(["/person", "/person-or-identity", "/identity-only"])(
      "refuses a blocked address on %s whatever the auth key: 429, the wait, no new failure",
      async (path) => {
        const { failed } = limiter(true);
        for (const token of [LIVE_AUTH_KEY, DEAD_AUTH_KEY]) {
          const res = await call(path, token);
          expect(res.status).toBe(429);
          expect(res.headers.get("retry-after")).toBe("60");
          const body = await readError(res);
          expect(body.error.code).toBe("rate_limited");
          expect(body.error.message).toBe(
            "Too many failed tries from this address. Try again later.",
          );
        }
        // A refused try is not one more failure: the wait does not grow
        // while a client keeps asking.
        expect(failed).toEqual([]);
      },
    );

    it.each(["/person", "/person-or-identity", "/identity-only"])(
      "tells an address refused only for its tries in flight so on %s, not that it failed",
      async (path) => {
        const { failed } = limiter(true, "busy");
        for (const token of [LIVE_AUTH_KEY, DEAD_AUTH_KEY]) {
          const res = await call(path, token);
          expect(res.status).toBe(429);
          expect(res.headers.get("retry-after")).toBe("1");
          const body = await readError(res);
          expect(body.error.code).toBe("rate_limited");
          expect(body.error.message).toBe(
            "Too many sign-in tries at once from this address. Retry shortly.",
          );
        }
        expect(failed).toEqual([]);
      },
    );

    it("refuses an address that failed too often before the key is read, a good key too", async () => {
      limiter(true);
      const res = await call("/identity-only", LIVE_AUTH_KEY);
      expect(res.status).toBe(429);
    });

    it("never limits a person's own key, on any route", async () => {
      limiter(true);
      expect((await call("/person-or-identity", ORG_KEY)).status).toBe(200);
      // This route asks a key for a vault header: refused for that, never
      // for the address.
      expect((await call("/person", ORG_KEY)).status).toBe(401);
    });
  });
});

describe("v2AuthDenial", () => {
  it("falls back to fixed text for a body that is not JSON", async () => {
    expect(await v2AuthDenial(new Response("nope", { status: 401 }))).toEqual({
      code: "unauthenticated",
      message: "Invalid API key or token.",
      details: [],
    });
    expect(await v2AuthDenial(new Response("nope", { status: 403 }))).toEqual({
      code: "forbidden",
      message: "Not allowed.",
      details: [],
    });
  });

  it("falls back when the body has the wrong shape", async () => {
    const res = Response.json({ error: { message: 42 } }, { status: 403 });
    expect((await v2AuthDenial(res)).message).toBe("Not allowed.");
  });

  it("passes nothing else from the body", async () => {
    const res = Response.json(
      {
        error: {
          message: "Not a member.",
          code: "not_member",
          type: "permission_error",
          internal: "do not show",
        },
        extra: "do not show",
      },
      { status: 403 },
    );
    expect(await v2AuthDenial(res)).toEqual({
      code: "forbidden",
      message: "Not a member.",
      details: [{ field: "", issue: "not_member", message: "Not a member." }],
    });
  });
});

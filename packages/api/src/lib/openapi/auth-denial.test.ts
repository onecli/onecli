import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ApiEnv } from "../../types";
import { errorBodySchema } from "./errors";
import { createV2Router, v2AuthDenial, v2Route } from "./route";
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
// Well formed, so it parses as an agent's credential. The check is stood in.
const LIVE_AGENT = `oc_agent_${"a".repeat(12)}_${"A".repeat(43)}`;

vi.mock("../../services/agent-auth", () => ({
  authenticateAgentCredential: async (token: string) =>
    token === LIVE_AGENT
      ? {
          agentId: "agent-1",
          credentialId: "a".repeat(12),
          organizationId: "org-1",
          vaultId: "vault-1",
          expiresAt: null,
        }
      : null,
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

  it("answers a live agent credential 403 forbidden, its code in details", async () => {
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

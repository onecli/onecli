import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "@hono/zod-openapi";
import { Hono } from "hono";
import type { ApiEnv } from "../../types";
import { errorBodySchema } from "./errors";
import { mountPersonRoute } from "./person-route";
import { createV2Router, v2Route } from "./route";
import { initSession } from "../../providers/session";
import { initSessionEnforcer } from "../../providers/session-enforcer";

// `v2Route({ auth: "person" })`: a signed-in person and no organization.
// For a call made by someone who belongs to none yet (taking up an invite).
// The handler gets the person and nothing of an organization.

vi.hoisted(() => {
  process.env.SECRET_ENCRYPTION_KEY = "test-secret";
});

/** The signed-in person has NO membership and NO vault anywhere. */
const state = vi.hoisted(() => ({ userRow: true }));

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    apiKey: { findUnique: async () => null },
    managingKey: { findUnique: async () => null, findFirst: async () => null },
    user: {
      findUnique: async () =>
        state.userRow ? { id: "user-1", email: "ada@example.test" } : null,
    },
    organizationMember: {
      findFirst: async () => null,
      findUnique: async () => null,
      findMany: async () => [],
    },
    workspace: { findFirst: async () => null, findUnique: async () => null },
  },
}));

const SESSION = "Bearer session-ada";
const ok = {
  200: {
    description: "Ok.",
    content: {
      "application/json": { schema: z.object({ userId: z.string() }) },
    },
  },
};

const personRoute = v2Route({
  method: "get",
  path: "/who",
  auth: "person",
  responses: ok,
});
const personCreate = v2Route({
  method: "post",
  path: "/who",
  auth: "person",
  responses: ok,
});
const userRoute = v2Route({
  method: "get",
  path: "/org-who",
  auth: "user",
  authOptions: { requireWorkspace: false },
  responses: ok,
});

const makeApp = (): Hono<ApiEnv> => {
  const v2 = createV2Router();
  mountPersonRoute(v2, personRoute, (c) =>
    c.json({ userId: c.get("sessionUser").userId }, 200),
  );
  mountPersonRoute(v2, personCreate, (c) =>
    c.json({ userId: c.get("sessionUser").userId }, 200),
  );
  v2.openapi(userRoute, (c) => c.json({ userId: c.get("auth").userId }, 200));
  const outer = new Hono<ApiEnv>();
  outer.route("/v2", v2);
  return outer;
};

const errorOf = async (res: Response) =>
  errorBodySchema.parse(await res.json()).error;

describe('v2Route auth: "person"', () => {
  beforeEach(() => {
    state.userRow = true;
    initSession({
      getSession: async (request) =>
        request.headers.get("authorization") === SESSION
          ? { id: "ada-auth", email: "ada@example.test" }
          : null,
    });
    initSessionEnforcer(async () => null);
  });

  it("a signed-in person with no organization is let in, as themselves", async () => {
    const res = await makeApp().request("/v2/who", {
      headers: { authorization: SESSION },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: "user-1" });
  });

  it("the control: the same person is refused on a `user` route, which needs an organization", async () => {
    const res = await makeApp().request("/v2/org-who", {
      headers: { authorization: SESSION },
    });
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe("unauthenticated");
  });

  it("no session, or a session with no user row, is 401 in the /v2 shape", async () => {
    const none = await makeApp().request("/v2/who");
    expect(none.status).toBe(401);
    expect(await errorOf(none)).toMatchObject({
      code: "unauthenticated",
      message: "Invalid API key or token.",
      details: [],
    });
    state.userRow = false;
    const noRow = await makeApp().request("/v2/who", {
      headers: { authorization: SESSION },
    });
    expect(noRow.status).toBe(401);
  });

  it("a session the sign-in policy refuses gets the policy's own 401, as on a `user` route", async () => {
    initSessionEnforcer(async () => ({
      error: "Sign in another way.",
      code: "policy_refused",
    }));
    const app = makeApp();
    const person = await app.request("/v2/who", {
      headers: { authorization: SESSION },
    });
    const user = await app.request("/v2/org-who", {
      headers: { authorization: SESSION },
    });
    expect(person.status).toBe(401);
    const denial = await errorOf(person);
    expect(denial.details).toEqual([
      {
        field: "",
        issue: "policy_refused",
        message: "Sign in another way.",
      },
    ]);
    // Word for word what the organization path answers.
    expect(user.status).toBe(401);
    expect({ ...(await errorOf(user)), requestId: null }).toEqual({
      ...denial,
      requestId: null,
    });
  });

  it("an unknown key is 401 before any session is read", async () => {
    let sessionReads = 0;
    initSession({
      getSession: async () => {
        sessionReads += 1;
        return { id: "ada-auth", email: "ada@example.test" };
      },
    });
    const res = await makeApp().request("/v2/who", {
      headers: { authorization: "Bearer oc_not_a_real_key" },
    });
    expect(res.status).toBe(401);
    // A bearer that says it is a key never falls through to the session.
    expect(sessionReads).toBe(0);
  });

  it("a create refuses Idempotency-Key: there is no organization to keep an answer under", async () => {
    const res = await makeApp().request("/v2/who", {
      method: "POST",
      headers: { authorization: SESSION, "idempotency-key": "k-1" },
    });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe("bad_request");
    expect(personCreate.middleware).toHaveLength(2);
  });

  it("names the session only in the OpenAPI file, never a key", () => {
    expect(personRoute.security).toEqual([{ personSession: [] }]);
    const v2 = createV2Router();
    mountPersonRoute(v2, personRoute, (c) => c.json({ userId: "x" }, 200));
    const doc = v2.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
    });
    expect(doc.paths?.["/who"]?.get?.security).toEqual([{ personSession: [] }]);
  });

  describe("refused when the app starts", () => {
    const base = { method: "post", path: "/x", responses: ok } as const;

    it("a role: there is no organization to hold one in", () => {
      expect(() => v2Route({ ...base, auth: "person", role: "admin" })).toThrow(
        /role needs auth "user"/,
      );
    });

    it("any option of the organization path, among them `keys`", () => {
      expect(() =>
        v2Route({ ...base, auth: "person", authOptions: { keys: true } }),
      ).toThrow(/authOptions needs auth "user"/);
      expect(() =>
        v2Route({
          ...base,
          auth: "person",
          authOptions: { requireWorkspace: true },
        }),
      ).toThrow(/authOptions needs auth "user"/);
    });

    it("accepting an Idempotency-Key", () => {
      expect(() =>
        v2Route({ ...base, auth: "person", idempotency: "accept" }),
      ).toThrow(/cannot accept an Idempotency-Key/);
      // The control: asking to refuse, or saying nothing, is fine.
      expect(() =>
        v2Route({ ...base, auth: "person", idempotency: "refuse" }),
      ).not.toThrow();
      expect(() => v2Route({ ...base, auth: "person" })).not.toThrow();
    });
  });

  it("the handler's type has no organization, vault or role: reading one does not compile", () => {
    const v2 = createV2Router();
    mountPersonRoute(v2, personRoute, (c) => {
      // The person is there.
      const person = c.get("sessionUser");
      const typed: { userId: string; userEmail: string } = person;
      // @ts-expect-error a person route has no `auth`: no organization
      c.get("auth");
      // @ts-expect-error nor the caller the failure audit reads
      c.get("auditCaller");
      // @ts-expect-error the person carries no organization
      void person.organizationId;
      // @ts-expect-error nor a vault
      void person.workspaceId;
      // @ts-expect-error nor a role
      void person.role;
      // @ts-expect-error and none can be set from the handler
      c.set("auth", { userId: "u" });
      return c.json({ userId: typed.userId }, 200);
    });
    // The control: on a `user` route the same reads compile.
    v2.openapi(userRoute, (c) => {
      const caller = c.get("auth");
      return c.json(
        { userId: `${caller.organizationId}:${caller.userId}` },
        200,
      );
    });
    expect(v2.routes.length).toBeGreaterThan(0);
  });
});

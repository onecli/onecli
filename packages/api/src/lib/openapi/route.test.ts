import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "@hono/zod-openapi";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ApiEnv } from "../../types";
import { ServiceError } from "../../services/errors";
import type { ServiceErrorCode } from "../../services/errors";
import {
  ERROR_CODES,
  ERROR_STATUS,
  SERVICE_ERROR_CODES,
  errorBodySchema,
} from "./errors";
import { createV2Router, v2NotFound, v2Route } from "./route";
import { authMdUrl } from "../agent-auth-discovery";
import { initSession } from "../../providers/session";

vi.hoisted(() => {
  process.env.SECRET_ENCRYPTION_KEY = "test-secret";
});

vi.mock("@onecli/db", () => ({
  // The error handler asks whether an error is the database client's own.
  Prisma: { PrismaClientKnownRequestError: class extends Error {} },
  db: {
    apiKey: { findUnique: async () => null },
    agentSession: { findUnique: async () => null },
    identityAuthKey: { findUnique: async () => null },
    user: { findUnique: async () => null },
    organizationMember: { findFirst: async () => null },
    workspace: { findFirst: async () => null, findUnique: async () => null },
  },
}));

const REQUEST_ID = "req-test-1";

/** Stands in for the api-server's request logger: it sets X-Request-Id first. */
const withRequestId = (v2: ReturnType<typeof createV2Router>) => {
  const outer = new Hono<ApiEnv>();
  outer.use("*", async (c, next) => {
    c.header("X-Request-Id", REQUEST_ID);
    await next();
  });
  outer.route("/v2", v2);
  // As mountV2 does: a path no /v2 route knows still gets the /v2 404.
  outer.all("/v2/*", v2NotFound);
  return outer;
};

const readError = async (res: Response) =>
  errorBodySchema.parse(await res.json());

describe("error codes", () => {
  it("lists every code once, each with one status", () => {
    expect([...ERROR_CODES].sort()).toEqual(Object.keys(ERROR_STATUS).sort());
  });

  it("maps every service code to a /v2 code", () => {
    const codes: ServiceErrorCode[] = [
      "NOT_FOUND",
      "BAD_REQUEST",
      "UNPROCESSABLE",
      "CONFLICT",
      "FORBIDDEN",
      "GONE",
      "RATE_LIMITED",
      "UNAUTHENTICATED",
      "UNAVAILABLE",
    ];
    expect(Object.keys(SERVICE_ERROR_CODES).sort()).toEqual(codes.sort());
  });
});

describe("v2Route", () => {
  it("requires auth: a compile error, and a throw at runtime", () => {
    // @ts-expect-error auth is required
    const make = () => v2Route({ method: "get", path: "/y", responses: {} });
    expect(make).toThrow(/auth must be/);
  });

  it("declares the security scheme for each mode", () => {
    const base = { method: "get", path: "/z", responses: {} } as const;
    expect(v2Route({ ...base, auth: "user" }).security).toEqual([
      { userBearer: [] },
    ]);
    expect(v2Route({ ...base, auth: "agentSession" }).security).toEqual([
      { agentSessionBearer: [] },
    ]);
    expect(v2Route({ ...base, auth: "agentSessionOrUser" }).security).toEqual([
      { agentSessionBearer: [] },
      { userBearer: [] },
    ]);
    expect(v2Route({ ...base, auth: "identity" }).security).toEqual([
      { identityBearer: [] },
    ]);
    expect(v2Route({ ...base, auth: "userOrIdentity" }).security).toEqual([
      { userBearer: [] },
      { identityBearer: [] },
    ]);
    expect(v2Route({ ...base, auth: "person" }).security).toEqual([
      { personSession: [] },
    ]);
    expect(v2Route({ ...base, auth: "none" }).security).toEqual([]);
  });

  it("lets only user routes accept an Idempotency-Key", () => {
    const post = { method: "post", path: "/p", responses: {} } as const;
    const keyParam = (route: object) =>
      JSON.stringify(Reflect.get(route, "parameters"));
    for (const mode of [
      "agentSession",
      "agentSessionOrUser",
      "identity",
      "userOrIdentity",
      "person",
      "none",
    ] as const) {
      expect(keyParam(v2Route({ ...post, auth: mode }))).toContain(
        "Not accepted on this call",
      );
      if (mode === "none") continue;
      expect(() =>
        v2Route({ ...post, auth: mode, idempotency: "accept" }),
      ).toThrow(/cannot accept an Idempotency-Key/);
    }
    expect(keyParam(v2Route({ ...post, auth: "user" }))).not.toContain(
      "Not accepted on this call",
    );
  });

  it.each(["person", "identity"] as const)(
    "refuses options of the user path on a %s route",
    (mode) => {
      expect(() =>
        v2Route({
          method: "get",
          path: "/o",
          auth: mode,
          authOptions: { requireWorkspace: false },
          responses: {},
        }),
      ).toThrow(/authOptions needs auth "user"/);
    },
  );

  it("writes who may call it into x-onecli-access, from what its middleware checks", () => {
    const get = { method: "get", path: "/a", responses: {} } as const;
    const post = { method: "post", path: "/a", responses: {} } as const;
    const access = (route: object) => Reflect.get(route, "x-onecli-access");
    expect(access(v2Route({ ...get, auth: "user" }))).toEqual({
      credentials: ["key", "personSession"],
      role: "member",
      keyPermission: "manage",
    });
    expect(
      access(
        v2Route({
          ...post,
          auth: "user",
          role: "owner",
          authOptions: { keys: false },
        }),
      ),
    ).toEqual({ credentials: ["personSession"], role: "owner" });
    expect(
      access(
        v2Route({
          ...get,
          auth: "user",
          role: "admin",
          authOptions: { permission: "approve" },
        }),
      ),
    ).toEqual({
      credentials: ["key", "personSession"],
      role: "admin",
      keyPermission: "approve",
    });
    expect(
      access(
        v2Route({
          ...get,
          auth: "user",
          authOptions: { requireOrganization: false },
        }),
      ),
    ).toEqual({
      credentials: ["key", "personSession"],
      keyPermission: "manage",
    });
    expect(access(v2Route({ ...get, auth: "agentSession" }))).toEqual({
      credentials: ["agentSession"],
    });
    expect(access(v2Route({ ...get, auth: "agentSessionOrUser" }))).toEqual({
      credentials: ["agentSession", "key", "personSession"],
      role: "member",
      keyPermission: "manage",
    });
    expect(access(v2Route({ ...get, auth: "identity" }))).toEqual({
      credentials: ["identity"],
    });
    expect(access(v2Route({ ...post, auth: "userOrIdentity" }))).toEqual({
      credentials: ["key", "personSession", "identity"],
      role: "member",
      keyPermission: "manage",
    });
    expect(access(v2Route({ ...post, auth: "person" }))).toEqual({
      credentials: ["personSession"],
    });
    expect(access(v2Route({ ...get, auth: "none" }))).toEqual({
      credentials: [],
    });
  });
});

describe("/v2 errors", () => {
  let app: Hono<ApiEnv>;

  beforeAll(() => {
    initSession({ getSession: async () => null });
    const v2 = createV2Router();
    const echo = v2Route({
      method: "post",
      path: "/echo",
      auth: "none",
      request: {
        body: {
          content: {
            "application/json": {
              schema: z.object({
                name: z.string().max(3),
                inner: z.object({ count: z.number() }),
              }),
            },
          },
        },
      },
      responses: {
        200: {
          description: "Echo.",
          content: {
            "application/json": { schema: z.object({ name: z.string() }) },
          },
        },
      },
    });
    v2.openapi(echo, (c) => c.json({ name: c.req.valid("json").name }, 200));
    const throwing = (path: string, err: () => Error) =>
      v2.openapi(
        v2Route({
          method: "get",
          path,
          auth: "none",
          responses: { 200: { description: "Never." } },
        }),
        () => {
          throw err();
        },
      );
    for (const code of Object.keys(SERVICE_ERROR_CODES)) {
      const typed = z
        .enum([
          "NOT_FOUND",
          "BAD_REQUEST",
          "UNPROCESSABLE",
          "CONFLICT",
          "FORBIDDEN",
          "GONE",
          "RATE_LIMITED",
          "UNAUTHENTICATED",
          "UNAVAILABLE",
        ])
        .parse(code);
      throwing(`/svc-${code}`, () => new ServiceError(typed, `svc ${code}`));
    }
    throwing(
      "/svc-with-details",
      () =>
        new ServiceError("FORBIDDEN", "not on this plan", [
          { field: "plan", issue: "plan_required", message: "enterprise" },
        ]),
    );
    throwing("/boom", () => new Error("secret database detail"));
    throwing("/http", () => new HTTPException(400, { message: "bad input" }));
    v2.openapi(
      v2Route({
        method: "get",
        path: "/private",
        auth: "user",
        responses: { 200: { description: "Ok." } },
      }),
      (c) => c.body(null, 200),
    );
    v2.openapi(
      v2Route({
        method: "get",
        path: "/session-only",
        auth: "agentSession",
        responses: { 200: { description: "Ok." } },
      }),
      (c) => c.body(null, 200),
    );
    for (const [path, auth] of [
      ["/identity-only", "identity"],
      ["/person-or-identity", "userOrIdentity"],
    ] as const) {
      v2.openapi(
        v2Route({
          method: "get",
          path,
          auth,
          responses: { 200: { description: "Ok." } },
        }),
        (c) => c.body(null, 200),
      );
    }
    app = withRequestId(v2);
  });

  it("turns a zod failure into validation_failed, one detail per issue", async () => {
    const res = await app.request("/v2/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "toolong", inner: { count: "x" } }),
    });
    expect(res.status).toBe(422);
    const body = await readError(res);
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.requestId).toBe(REQUEST_ID);
    expect(body.error.details.map((d) => d.field).sort()).toEqual([
      "inner.count",
      "name",
    ]);
  });

  it("passes a valid body", async () => {
    const res = await app.request("/v2/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "ab", inner: { count: 1 } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: "ab" });
  });

  it("answers malformed JSON with bad_request", async () => {
    const res = await app.request("/v2/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(res.status).toBe(400);
    expect((await readError(res)).error.code).toBe("bad_request");
  });

  it.each(Object.entries(SERVICE_ERROR_CODES))(
    "maps ServiceError %s to %s",
    async (serviceCode, code) => {
      const res = await app.request(`/v2/svc-${serviceCode}`);
      expect(res.status).toBe(ERROR_STATUS[code]);
      const body = await readError(res);
      // A 401 also points at the page on how to authenticate.
      const docUrl = code === "unauthenticated" ? authMdUrl() : null;
      expect(body.error).toEqual({
        code,
        message: `svc ${serviceCode}`,
        details: [],
        requestId: REQUEST_ID,
        ...(docUrl === null ? {} : { docUrl }),
      });
    },
  );

  it("passes a service error's details on, in the detail shape", async () => {
    const res = await app.request("/v2/svc-with-details");
    expect(res.status).toBe(403);
    const body = await readError(res);
    expect(body.error).toEqual({
      code: "forbidden",
      message: "not on this plan",
      details: [
        { field: "plan", issue: "plan_required", message: "enterprise" },
      ],
      requestId: REQUEST_ID,
    });
  });

  it("never shows the real text of a 500", async () => {
    const res = await app.request("/v2/boom");
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("secret database detail");
    const body = errorBodySchema.parse(JSON.parse(text));
    expect(body.error.code).toBe("internal");
    expect(body.error.requestId).toBe(REQUEST_ID);
  });

  it("maps a 4xx HTTPException", async () => {
    const res = await app.request("/v2/http");
    expect(res.status).toBe(400);
    expect((await readError(res)).error.code).toBe("bad_request");
  });

  it("answers an unknown path with not_found in the /v2 shape", async () => {
    const res = await app.request("/v2/nope");
    expect(res.status).toBe(404);
    const body = await readError(res);
    expect(body.error.code).toBe("not_found");
    expect(body.error.details).toEqual([]);
  });

  it("refuses a user route without a credential", async () => {
    const res = await app.request("/v2/private");
    expect(res.status).toBe(401);
    const body = await readError(res);
    expect(body.error.code).toBe("unauthenticated");
    expect(body.error.requestId).toBe(REQUEST_ID);
  });

  it("refuses an agent session route for every bearer that is not a live session's token", async () => {
    const unknown = `oc_agent_${"a".repeat(12)}_${"A".repeat(43)}`;
    for (const authorization of [
      `Bearer ${unknown}`,
      `Bearer oc_key_${"a".repeat(12)}_${"A".repeat(43)}`,
      `Bearer oc_connect_${"a".repeat(12)}_${"A".repeat(43)}`,
      "Bearer oc_agent_",
      "Basic eDp5",
      undefined,
    ]) {
      const res = await app.request("/v2/session-only", {
        headers: authorization === undefined ? {} : { authorization },
      });
      expect({ authorization, status: res.status }).toEqual({
        authorization,
        status: 401,
      });
      const body = await readError(res);
      expect(body.error.code).toBe("unauthenticated");
      expect(body.error.message).toBe("Invalid API key or token.");
    }
  });

  it("refuses an identity route for every bearer that is not a live auth key, with one answer", async () => {
    const shaped = (prefix: string) =>
      `Bearer ${prefix}${"a".repeat(12)}_${"A".repeat(43)}`;
    for (const authorization of [
      shaped("oc_auth_"),
      shaped("oc_key_"),
      shaped("oc_agent_"),
      "Bearer oc_auth_",
      "Basic eDp5",
      undefined,
    ]) {
      const res = await app.request("/v2/identity-only", {
        headers: authorization === undefined ? {} : { authorization },
      });
      expect({ authorization, status: res.status }).toEqual({
        authorization,
        status: 401,
      });
      const body = await readError(res);
      expect(body.error.code).toBe("unauthenticated");
      expect(body.error.message).toBe("Invalid API key or token.");
      expect(body.error.details).toEqual([]);
    }
  });

  it("never reads a bearer shaped like an auth key as a signed-in person", async () => {
    // A session is there. The auth key does not check out, and the call
    // must not fall through to it.
    initSession({
      getSession: async () => ({ id: "user-1", email: "p@example.com" }),
    });
    try {
      const res = await app.request("/v2/person-or-identity", {
        headers: {
          authorization: `Bearer oc_auth_${"a".repeat(12)}_${"A".repeat(43)}`,
        },
      });
      expect(res.status).toBe(401);
      expect((await readError(res)).error.code).toBe("unauthenticated");
    } finally {
      initSession({ getSession: async () => null });
    }
  });

  it("gives requestId null when no logger set one", async () => {
    const bare = createV2Router();
    const res = await bare.request("/nothing");
    expect(res.status).toBe(404);
    expect((await readError(res)).error.requestId).toBeNull();
  });
});

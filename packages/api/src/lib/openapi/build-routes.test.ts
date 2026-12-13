import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import type { ApiEnv } from "../../types";
import { errorBodySchema } from "./errors";

// `/v2` routes a build adds (`ApiHooks.v2Routes`): the default adds none,
// each added route has the same sign-in and error answers as a shared one,
// and none can take a shared route's path.

vi.hoisted(() => {
  process.env.SECRET_ENCRYPTION_KEY = "test-secret";
  process.env.OAUTH_STATE_SECRET = "test-secret";
});

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    apiKey: { findUnique: async () => null },
    user: { findUnique: async () => null },
    organizationMember: { findFirst: async () => null },
    workspace: { findFirst: async () => null, findUnique: async () => null },
  },
}));

type V2 = typeof import("./route");
type Build = typeof import("./build-routes");

let createApiApp: typeof import("../../app").createApiApp;
let createV2App: typeof import("./app").createV2App;
let v2Route: V2["v2Route"];
let pathsMeet: Build["pathsMeet"];

const signedOut = { getSession: async () => null };
const ok = { 200: { description: "Ok." } };

beforeAll(async () => {
  ({ createApiApp } = await import("../../app"));
  ({ createV2App } = await import("./app"));
  ({ v2Route } = await import("./route"));
  ({ pathsMeet } = await import("./build-routes"));
}, 30_000);

const routesOf = (app: Hono<ApiEnv>) =>
  app.routes.map((r) => `${r.method} ${r.path}`).sort();

describe("a build's /v2 routes", () => {
  it("the default adds nothing: the same routes with and without an empty hook", () => {
    const plain = createV2App();
    expect(routesOf(createV2App({ routes: () => {} }))).toEqual(
      routesOf(plain),
    );
    expect(routesOf(createV2App({}))).toEqual(routesOf(plain));
  });

  it("an added route is served beside the shared ones, with the same sign-in and error shape", async () => {
    const app = createApiApp(signedOut, {
      hooks: {
        v2Routes: (v2) => {
          v2.openapi(
            v2Route({
              method: "get",
              path: "/extras",
              auth: "user",
              authOptions: { requireWorkspace: false },
              responses: ok,
            }),
            (c) => c.json({ ok: true }, 200),
          );
          v2.openapi(
            v2Route({
              method: "post",
              path: "/extras",
              auth: "user",
              authOptions: { requireWorkspace: false },
              request: {},
              responses: ok,
            }),
            (c) => c.json({ ok: true }, 200),
          );
        },
      },
    });
    // Signed out: refused by the wrapper's own sign-in, in the /v2 shape.
    const res = await app.request("/v2/extras");
    expect(res.status).toBe(401);
    expect(errorBodySchema.parse(await res.json()).error.code).toBe(
      "unauthenticated",
    );
    const post = await app.request("/v2/extras", { method: "POST" });
    expect(post.status).toBe(401);
    // An unknown path under it is the /v2 not found.
    const lost = await app.request("/v2/extras/nothing");
    expect(lost.status).toBe(404);
    expect(errorBodySchema.parse(await lost.json()).error.code).toBe(
      "not_found",
    );
    // The shared routes are as they were.
    expect((await app.request("/v2/health")).status).toBe(200);
    expect((await app.request("/v2/vaults")).status).toBe(401);
  });

  it("without the hook the same path is not found (the control)", async () => {
    const app = createApiApp(signedOut);
    const res = await app.request("/v2/extras");
    expect(res.status).toBe(404);
    expect(errorBodySchema.parse(await res.json()).error.code).toBe(
      "not_found",
    );
  });

  it("a build without the hosted additions answers not found on each of their paths", async () => {
    // The paths the build with private code adds. This file is in every
    // build, so in the open-source build this is the proof that none is served.
    const app = createApiApp(signedOut);
    for (const [method, path] of [
      ["GET", "/v2/members"],
      ["GET", "/v2/members/some-id"],
      ["PATCH", "/v2/members/some-id"],
      ["DELETE", "/v2/members/some-id"],
      ["POST", "/v2/members/some-id/transfer-ownership"],
      ["GET", "/v2/invites"],
      ["POST", "/v2/invites"],
      ["POST", "/v2/invites/accept"],
      ["DELETE", "/v2/invites/some-id"],
      ["GET", "/v2/people"],
      ["GET", "/v2/vaults/some-id/access"],
      ["PUT", "/v2/vaults/some-id/access"],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: { "content-type": "application/json" },
        ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(
        errorBodySchema.parse(await res.json()).error.code,
        `${method} ${path}`,
      ).toBe("not_found");
    }
  });

  it("refuses a route not made with v2Route: a plain app.get, a hand-made route, a middleware on *", () => {
    expect(() =>
      createV2App({
        routes: (v2) => {
          v2.get("/plain", (c) => c.json({ open: true }));
        },
      }),
    ).toThrow(/GET \/plain: a build's route must be made with v2Route/);

    expect(() =>
      createV2App({
        routes: (v2) => {
          v2.use("*", async (_c, next) => next());
        },
      }),
    ).toThrow(/must be made with v2Route/);

    expect(() =>
      createV2App({
        routes: (v2) => {
          // `createRoute`-shaped, but not from `v2Route`: no sign-in on it.
          v2.openapi(
            {
              method: "get",
              path: "/hand-made",
              responses: ok,
              getRoutingPath: () => "/hand-made",
            },
            (c) => c.json({ open: true }, 200),
          );
        },
      }),
    ).toThrow(/GET \/hand-made: a build's route must be made with v2Route/);
  });

  it("refuses a route on a path a shared route answers, under any spelling", () => {
    const add = (method: "get" | "delete" | "post", path: string) => () =>
      createV2App({
        routes: (v2) => {
          v2.openapi(
            v2Route({
              method,
              path,
              auth: "user",
              ...(method === "post" ? { request: {} } : {}),
              responses: ok,
            }),
            (c) => c.json({ taken: true }, 200),
          );
        },
      });
    // The very path.
    expect(add("get", "/vaults")).toThrow(/already answers this path/);
    expect(add("get", "/health")).toThrow(/already answers this path/);
    // The same path with another parameter name.
    expect(add("get", "/vaults/{vaultId}")).toThrow(
      /shared route GET \/vaults\/\{id\} already answers/,
    );
    // A fixed word where the shared route has a parameter.
    expect(add("delete", "/vaults/shared")).toThrow(
      /already answers this path/,
    );
    // The control: a method the shared path does not serve, and a new path.
    expect(add("delete", "/health")).not.toThrow();
    expect(add("get", "/vaults/{id}/extras")).not.toThrow();
  });

  it("a shadowing route never runs: the shared answer is unchanged when the build is refused", async () => {
    expect(() =>
      createApiApp(signedOut, {
        hooks: {
          v2Routes: (v2) => {
            v2.openapi(
              v2Route({
                method: "get",
                path: "/health",
                auth: "none",
                responses: ok,
              }),
              (c) => c.json({ status: "taken" }, 200),
            );
          },
        },
      }),
    ).toThrow(/already answers this path/);
  });

  it("pathsMeet: equal parts or a parameter on either side, same length only", () => {
    expect(pathsMeet("/a/:id", "/a/{other}")).toBe(true);
    expect(pathsMeet("/a/fixed", "/a/:id")).toBe(true);
    expect(pathsMeet("/a/:id", "/a/fixed")).toBe(true);
    expect(pathsMeet("/a/x", "/a/y")).toBe(false);
    expect(pathsMeet("/a/:id", "/a/:id/b")).toBe(false);
    expect(pathsMeet("/a", "/b")).toBe(false);
  });
});

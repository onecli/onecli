import { beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ApiEnv } from "../types";
import { errorBodySchema } from "./openapi/errors";
import { createRequestLogger, type RequestLine } from "./request-log";

// The request logger in front of the real API app, the way the api-server
// mounts it (apps/api-server/src/app.ts). Guards the ordering: the logger
// sets X-Request-Id before `next()`, and the `/v2` error body reads it from
// the response headers (openapi/errors.ts `requestIdOf`).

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

const lines: RequestLine[] = [];
let server: Hono;

beforeAll(async () => {
  const { createApiApp } = await import("../app");
  const api: Hono<ApiEnv> = createApiApp(
    { getSession: async () => null },
    { version: "9.9.9" },
  );
  server = new Hono();
  server.use(
    "*",
    createRequestLogger((line) => {
      lines.push(line);
    }),
  );
  server.route("/", api);
}, 30_000);

describe("request log in front of the API app", () => {
  it("a /v2 404 body quotes the X-Request-Id header", async () => {
    const res = await server.request("/v2/nothing-here");
    expect(res.status).toBe(404);
    const header = res.headers.get("X-Request-Id");
    expect(header).toMatch(/^[0-9a-f-]{36}$/);
    const body = errorBodySchema.parse(await res.json());
    expect(body.error.requestId).toBe(header);
    expect(lines.at(-1)?.requestId).toBe(header);
  });

  it("/v2/health answers and writes no line", async () => {
    const before = lines.length;
    const res = await server.request("/v2/health");
    expect(res.status).toBe(200);
    expect(lines).toHaveLength(before);
  });
});

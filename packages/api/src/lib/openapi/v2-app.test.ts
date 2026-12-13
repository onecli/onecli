import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import type { ApiEnv } from "../../types";
import { errorBodySchema } from "./errors";
import { healthBodySchema } from "./app";

// `/v2` through the real `createApiApp`, beside an unchanged `/v1`.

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

let app: Hono<ApiEnv>;

beforeAll(async () => {
  const { createApiApp } = await import("../../app");
  app = createApiApp({ getSession: async () => null }, { version: "9.9.9" });
}, 30_000);

describe("/v2 in createApiApp", () => {
  it("serves GET /v2/health with no credential", async () => {
    const res = await app.request("/v2/health");
    expect(res.status).toBe(200);
    const body = healthBodySchema.parse(await res.json());
    expect(body.version).toBe("9.9.9");
  });

  it("answers an unknown /v2 path in the /v2 shape", async () => {
    const res = await app.request("/v2/nothing-here");
    expect(res.status).toBe(404);
    expect(errorBodySchema.parse(await res.json()).error.code).toBe(
      "not_found",
    );
  });

  it("leaves /v1 as it was", async () => {
    const health = await app.request("/v1/health");
    expect(health.status).toBe(200);
    const missing = await app.request("/v1/nothing-here");
    expect(missing.status).toBe(404);
    const body: unknown = await missing.json();
    expect(body).toMatchObject({ error: { type: "invalid_request_error" } });
    expect(errorBodySchema.safeParse(body).success).toBe(false);
    const unauthorized = await app.request("/v1/secrets");
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({
      error: {
        message: "Invalid API key or token.",
        type: "authentication_error",
      },
    });
  });
});

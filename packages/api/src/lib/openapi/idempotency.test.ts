import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAPIHono, z } from "@hono/zod-openapi";

const deleteMany = vi.hoisted(() => vi.fn(async () => ({ count: 3 })));

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: { idempotencyKey: { deleteMany } },
}));

import {
  IDEMPOTENCY_TTL_MS,
  deleteExpiredIdempotencyKeys,
  isStoredStatus,
  requestHash,
  requestTarget,
  startIdempotencyCleanup,
} from "./idempotency";
import { v2Route } from "./route";

afterEach(() => {
  vi.useRealTimers();
  deleteMany.mockClear();
});

describe("requestHash", () => {
  it("is the same for one JSON body in any key order", () => {
    expect(requestHash('{"a":1,"b":{"c":2,"d":3}}')).toBe(
      requestHash('{ "b": { "d": 3, "c": 2 }, "a": 1 }'),
    );
  });

  it("differs for another body", () => {
    expect(requestHash('{"a":1}')).not.toBe(requestHash('{"a":2}'));
  });

  it("differs for another path value under one declared route", () => {
    const body = '{"name":"x"}';
    expect(requestHash(body, "/v2/vaults/a/items")).not.toBe(
      requestHash(body, "/v2/vaults/b/items"),
    );
  });

  it("cannot be made to collide by moving text between target and body", () => {
    expect(requestHash("b", "a")).not.toBe(requestHash("", "ab"));
  });
});

describe("requestTarget", () => {
  it("keeps the path and sorts the query", () => {
    expect(requestTarget("http://x/v2/things?b=2&a=1&a=0")).toBe(
      "/v2/things?a=0&a=1&b=2",
    );
  });

  it("is the bare path with no query", () => {
    expect(requestTarget("http://x/v2/things")).toBe("/v2/things");
  });
});

describe("isStoredStatus", () => {
  it("stores final answers and frees retry-later ones", () => {
    expect([200, 201, 400, 404, 409, 422].every(isStoredStatus)).toBe(true);
    expect([429, 500, 502, 503].some(isStoredStatus)).toBe(false);
  });
});

describe("clean-up", () => {
  it("deletes rows whose expiry has passed", async () => {
    const now = new Date("2026-11-24T00:00:00Z");
    expect(await deleteExpiredIdempotencyKeys(now)).toBe(3);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lte: now } },
    });
  });

  it("runs a minute after boot, then every 24 hours", async () => {
    vi.useFakeTimers();
    const stop = startIdempotencyCleanup();
    expect(deleteMany).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(deleteMany).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(IDEMPOTENCY_TTL_MS);
    expect(deleteMany).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(IDEMPOTENCY_TTL_MS * 2);
    expect(deleteMany).toHaveBeenCalledTimes(2);
  });
});

describe("v2Route idempotency", () => {
  const ok = {
    201: {
      description: "Made.",
      content: { "application/json": { schema: z.object({ id: z.string() }) } },
    },
  };

  const docFor = (route: ReturnType<typeof v2Route>) => {
    const app = new OpenAPIHono();
    app.openapi(route, (c) => c.json({ id: "x" }, 201));
    return app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
    });
  };

  const headerParam = (route: ReturnType<typeof v2Route>) => {
    const op = docFor(route).paths?.["/things"]?.post;
    return JSON.stringify(op?.parameters ?? []);
  };

  it("documents the header on a create, and the 409 for in flight", () => {
    const route = v2Route({
      method: "post",
      path: "/things",
      auth: "user",
      responses: ok,
    });
    expect(headerParam(route)).toContain("Idempotency-Key");
    expect(headerParam(route)).toContain("Optional.");
    expect(Object.keys(route.responses)).toContain("409");
  });

  it("shows a refusing route as refusing", () => {
    const route = v2Route({
      method: "post",
      path: "/things",
      auth: "user",
      idempotency: "refuse",
      responses: ok,
    });
    expect(headerParam(route)).toContain("Not accepted on this call");
    expect(Object.keys(route.responses)).not.toContain("409");
  });

  it("refuses on a route with no principal", () => {
    const route = v2Route({
      method: "post",
      path: "/things",
      auth: "none",
      responses: ok,
    });
    expect(headerParam(route)).toContain("Not accepted on this call");
  });

  it("adds nothing to a read", () => {
    const route = v2Route({
      method: "get",
      path: "/things",
      auth: "user",
      responses: { 200: { description: "Ok." } },
    });
    expect(route.middleware).toHaveLength(1);
    expect(JSON.stringify(route)).not.toContain("Idempotency-Key");
  });
});

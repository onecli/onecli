import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { Prisma } from "@onecli/db";
import type { ApiEnv } from "../types";
import { errorHandler } from "../middleware/error-handler";
import { logger } from "./logger";
import { errorBodySchema } from "./openapi/errors";
import { createV2Router } from "./openapi/route";
import { BUSY_MESSAGE, isTransactionTimeout } from "./transaction-timeout";

/**
 * A transaction that ran out of time is "busy, try again" (503) on `/v1` and
 * on `/v2`, and nothing of the database's own words reaches the caller.
 */

const DATABASE_WORDS =
  "Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction. The timeout for this transaction was 5000 ms";

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError(DATABASE_WORDS, {
    code,
    clientVersion: "test",
  });

const FAULTS: Record<string, () => Error> = {
  timeout: () => prismaError("P2028"),
  // Another known database error: a unique key refused a write.
  "other-code": () => prismaError("P2002"),
  // The code alone is not enough: this is not the database client's error.
  lookalike: () => Object.assign(new Error(DATABASE_WORDS), { code: "P2028" }),
  plain: () => new Error(DATABASE_WORDS),
};

const v1App = () => {
  const app = new Hono<ApiEnv>();
  app.onError(errorHandler);
  for (const [name, make] of Object.entries(FAULTS)) {
    app.get(`/${name}`, () => {
      throw make();
    });
  }
  return app;
};

const v2App = () => {
  const v2 = createV2Router();
  for (const [name, make] of Object.entries(FAULTS)) {
    v2.get(`/${name}`, () => {
      throw make();
    });
  }
  const app = new Hono<ApiEnv>();
  app.route("/v2", v2);
  return app;
};

const NOT_A_TIMEOUT = ["other-code", "lookalike", "plain"];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isTransactionTimeout", () => {
  it("is true only for the database client's own error with code P2028", () => {
    expect(isTransactionTimeout(prismaError("P2028"))).toBe(true);
    expect(isTransactionTimeout(prismaError("P2002"))).toBe(false);
    expect(isTransactionTimeout(FAULTS.lookalike?.())).toBe(false);
    expect(isTransactionTimeout(new Error("P2028"))).toBe(false);
    expect(isTransactionTimeout("P2028")).toBe(false);
    expect(isTransactionTimeout(null)).toBe(false);
    expect(isTransactionTimeout(undefined)).toBe(false);
  });
});

describe("a transaction that ran out of time, on /v1", () => {
  it("answers 503 busy, with none of the database's words, and still logs the error", async () => {
    const logged = vi.spyOn(logger, "error").mockImplementation(() => {});
    const res = await v1App().request("/timeout");
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: { message: BUSY_MESSAGE, type: "api_error" },
    });
    expect(text).not.toMatch(/transaction|prisma|P2028|5000/i);
    // The log line is the one every unhandled error gets, with the error.
    expect(logged).toHaveBeenCalledTimes(1);
    const [fields, message] = logged.mock.calls[0] ?? [];
    expect(message).toBe("unhandled api error");
    expect(fields).toMatchObject({ err: { code: "P2028" } });
  });

  it.each(NOT_A_TIMEOUT)("still answers 500 for %s", async (name) => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const res = await v1App().request(`/${name}`);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: { message: "An unexpected error occurred.", type: "api_error" },
    });
    expect(text).not.toMatch(/transaction|prisma|P20/i);
  });
});

describe("a transaction that ran out of time, on /v2", () => {
  it("answers 503 unavailable, with none of the database's words, and still logs the error", async () => {
    const logged = vi.spyOn(logger, "error").mockImplementation(() => {});
    const res = await v2App().request("/v2/timeout");
    expect(res.status).toBe(503);
    const text = await res.text();
    const body = errorBodySchema.parse(JSON.parse(text));
    expect(body.error.code).toBe("unavailable");
    expect(body.error.message).toBe(BUSY_MESSAGE);
    expect(body.error.details).toEqual([]);
    expect(text).not.toMatch(/transaction|prisma|P2028|5000/i);
    expect(logged).toHaveBeenCalledTimes(1);
    const [fields, message] = logged.mock.calls[0] ?? [];
    expect(message).toBe("unhandled v2 error");
    expect(fields).toMatchObject({ err: { code: "P2028" } });
  });

  it.each(NOT_A_TIMEOUT)("still answers 500 for %s", async (name) => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const res = await v2App().request(`/v2/${name}`);
    expect(res.status).toBe(500);
    const text = await res.text();
    const body = errorBodySchema.parse(JSON.parse(text));
    expect(body.error.code).toBe("internal");
    expect(text).not.toMatch(/transaction|prisma|P20/i);
  });
});

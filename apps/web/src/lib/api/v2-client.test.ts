import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The `/v2` client: each verb's path and method, the one `/v2` error shape
 * read into a `V2ApiError` (request id included), a body that is not JSON,
 * the idempotency header, and a page's shape.
 */

const apiFetch =
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
vi.mock("@/lib/api-fetch", () => ({
  apiFetch: (path: string, init?: RequestInit) => apiFetch(path, init),
}));

const { V2ApiError, v2Delete, v2Get, v2Page, v2Patch, v2Post, v2Put } =
  await import("./v2-client");

const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const lastCall = () => {
  const call = apiFetch.mock.calls.at(-1);
  if (!call) throw new Error("apiFetch was not called");
  return { path: call[0], init: call[1] ?? {} };
};

const refusalOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof V2ApiError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
};

beforeEach(() => {
  apiFetch.mockReset();
});

describe("verbs", () => {
  it.each([
    ["GET", () => v2Get("/me"), undefined],
    ["POST", () => v2Post("/keys", { name: "a" }), { name: "a" }],
    ["PATCH", () => v2Patch("/vaults/v1", { name: "b" }), { name: "b" }],
    ["PUT", () => v2Put("/vaults/v1", { name: "c" }), { name: "c" }],
  ] as const)(
    "%s goes to /v2 with its method and body",
    async (method, call, body) => {
      apiFetch.mockResolvedValueOnce(json({ ok: true }));
      await expect(call()).resolves.toEqual({ ok: true });
      const { path, init } = lastCall();
      expect(path.startsWith("/v2/")).toBe(true);
      expect(init.method).toBe(method);
      expect(init.body).toBe(
        body === undefined ? undefined : JSON.stringify(body),
      );
    },
  );

  it("DELETE goes to /v2 with no body and reads a 204", async () => {
    apiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(v2Delete("/keys/k1")).resolves.toBeUndefined();
    const { path, init } = lastCall();
    expect(path).toBe("/v2/keys/k1");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBeUndefined();
  });

  it("never sends to /v1", async () => {
    apiFetch.mockImplementation(async () => json({}));
    await v2Get("me");
    expect(lastCall().path).toBe("/v2/me");
  });
});

describe("errors", () => {
  it("reads the /v2 shape, request id and details included", async () => {
    apiFetch.mockResolvedValueOnce(
      json(
        {
          error: {
            code: "conflict",
            message: "You already have a live key with this name.",
            details: [
              { field: "name", issue: "taken", message: "In use." },
              { not: "a detail" },
            ],
            requestId: "req-123",
          },
        },
        409,
      ),
    );
    const error = await refusalOf(v2Post("/keys", { name: "a" }));
    expect(error.status).toBe(409);
    expect(error.code).toBe("conflict");
    expect(error.message).toBe("You already have a live key with this name.");
    expect(error.details).toEqual([
      { field: "name", issue: "taken", message: "In use." },
    ]);
    expect(error.requestId).toBe("req-123");
  });

  it("a body that is not JSON keeps the status and the header's id", async () => {
    apiFetch.mockResolvedValueOnce(
      new Response("<html>Bad gateway</html>", {
        status: 502,
        headers: { "X-Request-Id": "edge-9" },
      }),
    );
    const error = await refusalOf(v2Get("/me"));
    expect(error.status).toBe(502);
    expect(error.code).toBeNull();
    expect(error.message).toBe("Request failed: 502");
    expect(error.details).toEqual([]);
    expect(error.requestId).toBe("edge-9");
  });

  it.each([
    ["30", 30],
    ["0", null],
    ["-5", null],
    ["soon", null],
  ])("reads Retry-After %j as %j seconds to wait", async (header, seconds) => {
    apiFetch.mockResolvedValueOnce(
      new Response("{}", { status: 429, headers: { "Retry-After": header } }),
    );
    expect((await refusalOf(v2Get("/me"))).retryAfterSeconds).toBe(seconds);
  });

  it("a refusal with no Retry-After names no wait", async () => {
    apiFetch.mockResolvedValueOnce(new Response("{}", { status: 429 }));
    expect((await refusalOf(v2Get("/me"))).retryAfterSeconds).toBeNull();
  });

  it("the /v1 shape is not mistaken for /v2", async () => {
    apiFetch.mockResolvedValueOnce(
      json({ error: { message: "nope", type: "authentication_error" } }, 401),
    );
    const error = await refusalOf(v2Get("/me"));
    expect(error.code).toBeNull();
    expect(error.status).toBe(401);
  });
});

describe("idempotency", () => {
  it("sends Idempotency-Key only when given", async () => {
    apiFetch.mockImplementation(async () => json({}));
    await v2Post("/vaults", { name: "a" }, { idempotencyKey: "idem-1" });
    const headers = new Headers(lastCall().init.headers);
    expect(headers.get("Idempotency-Key")).toBe("idem-1");

    await v2Post("/vaults", { name: "a" });
    expect(new Headers(lastCall().init.headers).has("Idempotency-Key")).toBe(
      false,
    );
  });

  it("keeps the caller's own headers beside it", async () => {
    apiFetch.mockImplementation(async () => json({}));
    await v2Post(
      "/vaults",
      {},
      { idempotencyKey: "idem-2", headers: { "X-Extra": "1" } },
    );
    const headers = new Headers(lastCall().init.headers);
    expect(headers.get("X-Extra")).toBe("1");
    expect(headers.get("Idempotency-Key")).toBe("idem-2");
  });
});

describe("v2Page", () => {
  it("passes the cursor and query, skips empty ones, answers a page", async () => {
    apiFetch.mockResolvedValueOnce(
      json({ data: [{ id: "a" }], nextCursor: "c2" }),
    );
    const page = await v2Page<{ id: string }>("/vaults", {
      q: "prod",
      cursor: "c1",
      empty: "",
      unset: undefined,
    });
    expect(page).toEqual({ data: [{ id: "a" }], nextCursor: "c2" });
    expect(lastCall().path).toBe("/v2/vaults?q=prod&cursor=c1");
  });

  it("a last page has a null cursor", async () => {
    apiFetch.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    const page = await v2Page<{ id: string }>("/vaults");
    expect(page.nextCursor).toBeNull();
    expect(lastCall().path).toBe("/v2/vaults");
  });
});

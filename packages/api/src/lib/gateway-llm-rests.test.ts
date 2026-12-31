import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "../services/errors";

/**
 * The gateway's door for LLM key rests: the organization and the ids go
 * in the query, the secret in its header, a redirect is never followed,
 * and every failure is one fixed UNAVAILABLE.
 */

const door = vi.hoisted(() => ({ open: true }));
vi.mock("./gateway-door", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-door")>()),
  gatewayDoor: () =>
    door.open ? { origin: "http://gw-internal", secret: "s".repeat(40) } : null,
}));

const calls: Array<{ url: URL; init: RequestInit }> = [];

const answering = (answer: (url: URL) => Response) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL, init: RequestInit) => {
      calls.push({ url, init });
      return answer(url);
    }),
  );

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const failureOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (err) {
    if (err instanceof ServiceError) return err;
    throw err;
  }
  throw new Error("expected a refusal");
};

describe("gateway-llm-rests", () => {
  beforeEach(() => {
    door.open = true;
    calls.length = 0;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the rests of the named keys, with their reasons", async () => {
    const { readLlmRests } = await import("./gateway-llm-rests");
    answering(() =>
      json({
        rests: [
          { keyId: "k1", wakesAtMs: 1_800_000_000_000, reason: "rate_limited" },
          { keyId: "k2", wakesAtMs: 1_800_000_000_000, reason: "new_word" },
        ],
      }),
    );
    const rests = await readLlmRests("org-1", ["k1", "k2", "k3"]);
    expect(rests.get("k1")).toEqual({
      wakesAt: new Date(1_800_000_000_000),
      reason: "rate_limited",
    });
    // A word this API does not know reads as no reason, never a failure.
    expect(rests.get("k2")?.reason).toBeNull();
    expect(rests.has("k3")).toBe(false);

    const { url, init } = calls[0]!;
    expect(url.pathname).toBe("/internal/llm-rests");
    expect(url.searchParams.get("organizationId")).toBe("org-1");
    expect(url.searchParams.get("keyIds")).toBe("k1,k2,k3");
    expect(new Headers(init.headers).get("x-gateway-secret")).toBe(
      "s".repeat(40),
    );
    expect(init.redirect).toBe("manual");
  });

  it("asks nothing for no keys, and in pages of 100 for many", async () => {
    const { readLlmRests } = await import("./gateway-llm-rests");
    answering(() => json({ rests: [] }));
    expect((await readLlmRests("org-1", [])).size).toBe(0);
    expect(calls).toEqual([]);

    const ids = Array.from({ length: 250 }, (_, n) => `k${String(n)}`);
    await readLlmRests("org-1", ids);
    expect(
      calls.map((c) => c.url.searchParams.get("keyIds")!.split(",").length),
    ).toEqual([100, 100, 50]);
  });

  it("wakes one key in its organization", async () => {
    const { wakeLlmKey } = await import("./gateway-llm-rests");
    answering(() => new Response(null, { status: 204 }));
    await wakeLlmKey("org-1", "k/1");
    const { url, init } = calls[0]!;
    expect(init.method).toBe("DELETE");
    expect(url.pathname).toBe("/internal/llm-rests/k%2F1");
    expect(url.searchParams.get("organizationId")).toBe("org-1");
  });

  it("is UNAVAILABLE when the gateway cannot be asked, whatever it said", async () => {
    const { readLlmRests, wakeLlmKey } = await import("./gateway-llm-rests");
    for (const answer of [
      () => json({ error: { code: "INVALID_QUERY" } }, 400),
      () => new Response(null, { status: 302, headers: { location: "/x" } }),
      () => json({ nope: true }),
    ]) {
      answering(answer);
      expect((await failureOf(readLlmRests("org-1", ["k1"]))).code).toBe(
        "UNAVAILABLE",
      );
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    expect((await failureOf(wakeLlmKey("org-1", "k1"))).code).toBe(
      "UNAVAILABLE",
    );
    door.open = false;
    expect((await failureOf(readLlmRests("org-1", ["k1"]))).code).toBe(
      "UNAVAILABLE",
    );
  });

  it("tells a wake the gateway never took from one that may have reached it", async () => {
    const { changedNothing, wakeLlmKey } = await import("./gateway-llm-rests");
    const failing = (error: Error) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw error;
        }),
      );
    const refused = (code: string) =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error(code), { code }),
      });

    answering(() => json({ error: { code: "FORBIDDEN" } }, 401));
    expect(changedNothing(await failureOf(wakeLlmKey("org-1", "k1")))).toBe(
      true,
    );
    // A 5xx may follow the change: the cache deleted the rest and lost its reply.
    answering(() => json({ error: { code: "UNAVAILABLE" } }, 503));
    expect(changedNothing(await failureOf(wakeLlmKey("org-1", "k1")))).toBe(
      false,
    );
    for (const code of [
      "ECONNREFUSED",
      "ENOTFOUND",
      "EAI_AGAIN",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "UND_ERR_CONNECT_TIMEOUT",
    ]) {
      failing(refused(code));
      expect(
        changedNothing(await failureOf(wakeLlmKey("org-1", "k1"))),
        code,
      ).toBe(true);
    }
    for (const error of [
      new DOMException("The operation timed out.", "TimeoutError"),
      refused("ECONNRESET"),
      new TypeError("fetch failed"),
    ]) {
      failing(error);
      expect(
        changedNothing(await failureOf(wakeLlmKey("org-1", "k1"))),
        error.message,
      ).toBe(false);
    }
    door.open = false;
    expect(changedNothing(await failureOf(wakeLlmKey("org-1", "k1")))).toBe(
      true,
    );
  });
});

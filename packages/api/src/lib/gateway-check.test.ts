import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayCheckInput } from "./gateway-check";

// Built here, 32 characters (the floor), so no key-shaped literal sits in
// the file.
const SECRET = "internal".repeat(4);
const env: { secret: string; privateUrl: string | null } = {
  secret: SECRET,
  privateUrl: "http://gw-private",
};
vi.mock("./env", () => ({
  getGatewayPrivateUrl: () => env.privateUrl,
  get GATEWAY_INTERNAL_SECRET() {
    return env.secret;
  },
}));
vi.mock("@onecli/db", () => ({ db: {} }));

const warn = vi.fn();
vi.mock("./logger", () => ({
  logger: { warn: (...a: unknown[]) => warn(...a) },
}));

type FetchArgs = [url: string, init: RequestInit];
const fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>();

const INPUT = {
  organizationId: "org-1",
  sessionId: "session-1",
  method: "GET",
  url: "https://api.example.com/v1/things",
};

const json = (status: number, body: unknown, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers });

const ask = async (input: GatewayCheckInput = INPUT) => {
  const { checkWithGateway } = await import("./gateway-check");
  return checkWithGateway(input);
};

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  warn.mockReset();
  env.secret = SECRET;
  env.privateUrl = "http://gw-private";
});
afterEach(() => vi.unstubAllGlobals());

describe("checkWithGateway", () => {
  it("asks the gateway's private address, with the secret and ids only", async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, { decision: "allowed", reason: "ok" }),
    );
    await ask();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("http://gw-private/internal/check");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("x-gateway-secret")).toBe(SECRET);
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    expect(
      typeof init?.body === "string" ? JSON.parse(init.body) : null,
    ).toEqual(INPUT);
  });

  it("names the service the call would name, and only when there is one", async () => {
    fetchMock.mockResolvedValue(
      json(200, { decision: "allowed", reason: "ok" }),
    );
    await ask({ ...INPUT, serviceId: "svc-1" });
    await ask({ ...INPUT, serviceId: undefined });
    const sent = fetchMock.mock.calls.map(([, init]) =>
      typeof init?.body === "string" ? JSON.parse(init.body) : null,
    );
    expect(sent).toEqual([{ ...INPUT, serviceId: "svc-1" }, INPUT]);
  });

  it("passes on each decision, with its service and rule", async () => {
    const { CHECK_DECISIONS } = await import("./gateway-check");
    for (const decision of CHECK_DECISIONS) {
      fetchMock.mockResolvedValueOnce(
        json(200, {
          decision,
          reason: "why",
          service: { id: "service-1", kind: "secret" },
          rule: { id: null, name: "a rule" },
        }),
      );
      expect(await ask()).toEqual({
        kind: "decided",
        decision,
        reason: "why",
        serviceId: "service-1",
        rule: { id: null, name: "a rule" },
        code: null,
        url: null,
        app: null,
      });
    }
    fetchMock.mockResolvedValueOnce(
      json(200, { decision: "no_service", reason: "none" }),
    );
    expect(await ask()).toEqual({
      kind: "decided",
      decision: "no_service",
      reason: "none",
      serviceId: null,
      rule: null,
      code: null,
      url: null,
      app: null,
    });
  });

  it("passes on the link for a person and the app", async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, {
        decision: "no_service",
        reason: "none",
        url: "https://app.onecli.sh/v/v1?add=gmail",
        app: { id: "gmail", name: "Gmail", extra: "dropped" },
      }),
    );
    expect(await ask()).toMatchObject({
      url: "https://app.onecli.sh/v/v1?add=gmail",
      app: { id: "gmail", name: "Gmail" },
    });
    // A link that is not one is no answer.
    fetchMock.mockResolvedValueOnce(
      json(200, { decision: "no_service", reason: "none", url: "not a link" }),
    );
    expect((await ask()).kind).toBe("unknown");
  });

  it("passes on the code of a usage limit's refusal, and no code that is not one", async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, {
        decision: "blocked",
        reason: "The limit is used up.",
        code: "limit_used_up",
      }),
    );
    expect(await ask()).toEqual({
      kind: "decided",
      decision: "blocked",
      reason: "The limit is used up.",
      serviceId: null,
      rule: null,
      code: "limit_used_up",
      url: null,
      app: null,
    });
    // A code is a short lower-case word. Anything else is not an answer.
    for (const code of ["", "Has Spaces", "<b>", "x".repeat(65), 7, null]) {
      fetchMock.mockResolvedValueOnce(
        json(200, { decision: "blocked", reason: "why", code }),
      );
      expect((await ask()).kind).toBe("unknown");
    }
  });

  it("is unknown, and never a decision, for anything it cannot read", async () => {
    const answers: (() => Response)[] = [
      () => json(200, { decision: "maybe", reason: "x" }),
      () => json(200, { decision: "allowed" }),
      () => json(200, { reason: "allowed" }),
      () => new Response("allowed", { status: 200 }),
      () => json(503, { decision: "unknown", reason: "The rules." }),
      () => json(503, { decision: "allowed", reason: "x" }),
      () => new Response("", { status: 503 }),
      () => json(401, { error: "unauthorized" }),
      () => json(404, { decision: "allowed", reason: "x" }),
      () => json(500, { decision: "allowed", reason: "x" }),
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://elsewhere/" },
        }),
    ];
    const kinds: string[] = [];
    for (const answer of answers) {
      fetchMock.mockResolvedValueOnce(answer());
      kinds.push((await ask()).kind);
    }
    expect(kinds).toEqual(answers.map(() => "unknown"));
  });

  it("passes on the gateway's own words when it did not decide", async () => {
    fetchMock.mockResolvedValueOnce(
      json(503, { decision: "unknown", reason: "The rules." }),
    );
    expect(await ask()).toEqual({ kind: "unknown", reason: "The rules." });
  });

  it("is unknown when the gateway does not answer, and logs no detail", async () => {
    fetchMock.mockRejectedValueOnce(
      new TypeError(`fetch failed for ${SECRET}`),
    );
    expect((await ask()).kind).toBe("unknown");
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain("fetch failed");
  });

  it("does not ask at all without an address or a usable secret", async () => {
    const cases: [string | null, string][] = [
      [null, SECRET],
      ["http://gw-private", ""],
      ["http://gw-private", SECRET.slice(0, 31)],
    ];
    for (const [privateUrl, secret] of cases) {
      env.privateUrl = privateUrl;
      env.secret = secret;
      expect((await ask()).kind).toBe("unknown");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says an address that is not a full one is not valid, without asking", async () => {
    for (const url of [
      "",
      "api.example.com/v1/things",
      "/v1/things",
      "ftp://api.example.com/v1/things",
      "https://",
    ]) {
      expect(await ask({ ...INPUT, url })).toEqual({ kind: "invalid" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is unknown, never a bad address, when the gateway refuses the question", async () => {
    fetchMock.mockResolvedValueOnce(json(400, { error: { code: "X" } }));
    expect(await ask()).toEqual({
      kind: "unknown",
      reason: "The gateway refused the question.",
    });
  });

  it("passes on a throttle, with a wait it can trust", async () => {
    const waits: [string | null, number][] = [
      ["17", 17],
      [null, 60],
      ["soon", 60],
      ["0", 60],
      ["999999", 60],
    ];
    for (const [header, seconds] of waits) {
      fetchMock.mockResolvedValueOnce(
        json(429, {}, header === null ? {} : { "retry-after": header }),
      );
      expect(await ask()).toEqual({
        kind: "throttled",
        retryAfterSeconds: seconds,
      });
    }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { agentGateway } from "../lib/agent-gateway";
import type { getGatewayPrivateUrl } from "../lib/env";
import { logger } from "../lib/logger";
import {
  CALL_TIMEOUT_MS,
  MAX_CALLS_AT_ONCE,
  MAX_REPLY_BYTES,
  SERVICE_ID_HEADER,
  callThroughGateway,
} from "./gateway-call";
import type { GatewayAnswer, GatewayCall } from "./gateway-call";

const settings = vi.hoisted(() => ({
  agentGateway: vi.fn<typeof agentGateway>(),
  privateUrl: vi.fn<typeof getGatewayPrivateUrl>(),
}));

vi.mock("../lib/agent-gateway", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/agent-gateway")>()),
  agentGateway: settings.agentGateway,
}));

vi.mock("../lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/env")>()),
  getGatewayPrivateUrl: settings.privateUrl,
}));

const GATEWAY_HOST = "gateway.onecli.test";
const GATEWAY = `https://${GATEWAY_HOST}`;
// Made here, so the file holds nothing shaped like a real token.
const SESSION_TOKEN = ["the", "session", "token"].join("-");
const CALLER_TOKEN = ["the", "caller", "token"].join("-");

const fetchStub = vi.fn<typeof fetch>();
/** What was logged as a warning. Silent, and set up again for each test. */
let warned = vi.spyOn(logger, "warn");

let made = 0;
/** A session no other test has used: the count of open calls is by session. */
const newSession = () => `session-${++made}`;

const call = (changes: Partial<GatewayCall> = {}): GatewayCall => ({
  sessionId: newSession(),
  token: SESSION_TOKEN,
  method: "GET",
  url: new URL("https://api.github.com/user"),
  headers: {},
  signal: new AbortController().signal,
  ...changes,
});

/** What the one call to the gateway was sent with. */
const sent = () => {
  expect(fetchStub).toHaveBeenCalledTimes(1);
  const [address, init] = fetchStub.mock.calls[0] ?? [];
  return {
    address: String(address),
    method: init?.method,
    headers: new Headers(init?.headers),
    body: init?.body,
    redirect: init?.redirect,
  };
};

/** The answer of a call that was answered. Fails the test otherwise. */
const answerOf = async (
  changes: Partial<GatewayCall> = {},
): Promise<GatewayAnswer> => {
  const result = await callThroughGateway(call(changes));
  if (result.kind !== "answered")
    throw new Error(`not answered: ${result.kind}`);
  return result.answer;
};

/** The answer to a call the gateway answers with `response`. */
const answerTo = (response: Response) => {
  fetchStub.mockResolvedValueOnce(response);
  return answerOf();
};

const bytes = (length: number, fill = "a") =>
  new TextEncoder().encode(fill.repeat(length));

/** A body that arrives in these pieces, and whether its rest was dropped. */
const inPieces = (...pieces: Uint8Array[]) => {
  const state = { dropped: false };
  const left = [...pieces];
  const body = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      const next = left.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
    cancel: () => {
      state.dropped = true;
    },
  });
  return { body, state };
};

/** Calls to the gateway that stay open until the test settles each one. */
const heldOpen = () => {
  const open: {
    answer: (response: Response) => void;
    fail: (reason: Error) => void;
  }[] = [];
  fetchStub.mockImplementation(
    (_address, init) =>
      new Promise<Response>((answer, fail) => {
        open.push({ answer, fail });
        init?.signal?.addEventListener("abort", () =>
          fail(new DOMException("The call was aborted.", "AbortError")),
        );
      }),
  );
  return open;
};

/** Each call's own time limit, fired by the test and not by a clock. */
const timeLimits = () => {
  const limits: AbortController[] = [];
  const asked = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const limit = new AbortController();
    limits.push(limit);
    return limit.signal;
  });
  const runOut = (index: number) =>
    limits[index]?.abort(new DOMException("Timed out.", "TimeoutError"));
  return { asked, runOut };
};

beforeEach(() => {
  vi.stubGlobal("fetch", fetchStub);
  fetchStub.mockReset().mockImplementation(async () => new Response("{}"));
  warned = vi.spyOn(logger, "warn").mockImplementation(() => {});
  settings.agentGateway
    .mockReset()
    .mockReturnValue({ scheme: "https", address: GATEWAY_HOST });
  settings.privateUrl.mockReset().mockReturnValue(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("which gateway address is called", () => {
  it.each(["https", "http"] as const)(
    "is the one the operator named, when agents are told %s and a private one is set",
    async (scheme) => {
      vi.stubEnv("ONECLI_MCP_GATEWAY_URL", "http://gateway.mesh:10255/");
      settings.agentGateway.mockReturnValue({ scheme, address: GATEWAY_HOST });
      // The gateway's internal port, which does not serve the address form.
      settings.privateUrl.mockReturnValue("http://gateway.internal:10259");
      await answerOf();
      expect(sent().address).toBe(
        "http://gateway.mesh:10255/r/api.github.com/user",
      );
    },
  );

  it("is the one agents are told when that is https, even with a private one set", async () => {
    settings.privateUrl.mockReturnValue("http://gateway.internal:10255");
    await answerOf();
    expect(sent().address).toBe(`${GATEWAY}/r/api.github.com/user`);
  });

  it("is the private one when agents are told a plain http address", async () => {
    settings.agentGateway.mockReturnValue({
      scheme: "http",
      address: "gateway.public.test:10255",
    });
    settings.privateUrl.mockReturnValue("http://gateway.internal:10255");
    await answerOf();
    expect(sent().address).toBe(
      "http://gateway.internal:10255/r/api.github.com/user",
    );
  });

  it("is the plain http address agents are told when no private one is set", async () => {
    settings.agentGateway.mockReturnValue({
      scheme: "http",
      address: "gateway.public.test:10255",
    });
    await answerOf();
    expect(sent().address).toBe(
      "http://gateway.public.test:10255/r/api.github.com/user",
    );
  });

  it("names the service's host with its port, then its path and its query", async () => {
    await answerOf({
      url: new URL("https://api.example.com:8443/v1/items/7?page=2&q=a%20b"),
    });
    expect(sent().address).toBe(
      `${GATEWAY}/r/api.example.com:8443/v1/items/7?page=2&q=a%20b`,
    );
  });

  it("calls the service's root when the address has no path", async () => {
    await answerOf({ url: new URL("https://api.example.com") });
    expect(sent().address).toBe(`${GATEWAY}/r/api.example.com/`);
  });
});

describe("what is sent", () => {
  it("sends the method and the body, and asks not to follow a redirect", async () => {
    await answerOf({ method: "PATCH", body: '{"name":"x"}' });
    expect(sent()).toMatchObject({
      method: "PATCH",
      body: '{"name":"x"}',
      redirect: "manual",
    });
  });

  it("sends the session's token, and never a credential the caller wrote", async () => {
    await answerOf({
      headers: {
        Authorization: `Bearer ${CALLER_TOKEN}`,
        "Proxy-Authorization": `Basic ${CALLER_TOKEN}`,
        Cookie: `sid=${CALLER_TOKEN}`,
      },
    });
    const { headers } = sent();
    expect(headers.get("authorization")).toBe(`Bearer ${SESSION_TOKEN}`);
    expect(headers.has("proxy-authorization")).toBe(false);
    expect(headers.has("cookie")).toBe(false);
    expect(JSON.stringify([...headers])).not.toContain(CALLER_TOKEN);
  });

  it.each([
    "Host",
    "Content-Length",
    "Forwarded",
    "Via",
    "Connection",
    "Keep-Alive",
    "Proxy-Connection",
    "TE",
    "Trailer",
    "Transfer-Encoding",
    "Upgrade",
    "Expect",
    "X-Forwarded-For",
    "X-Forwarded-Host",
    "X-Forwarded-Proto",
    "x-forwarded-anything",
  ])("never sends on %s", async (name) => {
    await answerOf({ headers: { [name]: "1", Accept: "text/plain" } });
    const { headers } = sent();
    expect(headers.has(name)).toBe(false);
    expect(headers.get("accept")).toBe("text/plain");
  });

  it("sends on the caller's other headers, in any case of letters", async () => {
    await answerOf({
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "if-none-match": '"abc"',
      },
    });
    const { headers } = sent();
    expect(headers.get("accept")).toBe("application/vnd.github+json");
    expect(headers.get("x-github-api-version")).toBe("2022-11-28");
    expect(headers.get("if-none-match")).toBe('"abc"');
  });

  it("asks the gateway to hold a call for a person, whatever the caller wrote", async () => {
    await answerOf({ headers: { "X-OneCLI-Keep": "true" } });
    expect(sent().headers.get("x-onecli-keep")).toBe("false");
  });

  it("of the caller's headers for the gateway, sends on only the three that group calls", async () => {
    await answerOf({
      headers: {
        "X-OneCLI-Batch": "batch-1",
        "x-onecli-batch-label": "Send three mails",
        "x-onecli-batch-total": "3",
        "x-onecli-session": "another",
        "X-OneCLI-Decision": "allow",
        "x-onecli-anything-else": "1",
      },
    });
    const names = [...sent().headers.keys()].filter(
      (name) => name.startsWith("x-onecli-") && name !== "x-onecli-keep",
    );
    expect(names.sort()).toEqual([
      "x-onecli-batch",
      "x-onecli-batch-label",
      "x-onecli-batch-total",
    ]);
    expect(sent().headers.get("x-onecli-batch-label")).toBe("Send three mails");
  });

  it("names the service in its own header, whatever the caller wrote there", async () => {
    await answerOf({
      serviceId: "svc-1",
      headers: { "X-OneCLI-Service-Id": "svc-2" },
    });
    expect(sent().headers.get(SERVICE_ID_HEADER)).toBe("svc-1");
  });

  it("names no service when the call names none, whatever the caller wrote", async () => {
    await answerOf({ headers: { [SERVICE_ID_HEADER]: "svc-2" } });
    expect(sent().headers.has(SERVICE_ID_HEADER)).toBe(false);
  });

  it("says a body is JSON when the caller gave no content type", async () => {
    await answerOf({ method: "POST", body: "{}" });
    expect(sent().headers.get("content-type")).toBe("application/json");
  });

  it("keeps the content type the caller gave, in any case of letters", async () => {
    await answerOf({
      method: "POST",
      body: "a=1",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(sent().headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
  });

  it("names OneCLI to the service when the caller named no agent", async () => {
    await answerOf();
    expect(sent().headers.get("user-agent")).toBe("OneCLI/1.0");
  });

  it("keeps the agent the caller named, in any case of letters", async () => {
    await answerOf({
      headers: { "User-Agent": "acme-bot/2 (dana@example.com)" },
    });
    expect(sent().headers.get("user-agent")).toBe(
      "acme-bot/2 (dana@example.com)",
    );
  });

  it("adds no content type to a call with no body", async () => {
    await answerOf();
    expect(sent().headers.has("content-type")).toBe(false);
    expect(sent().body).toBeUndefined();
  });
});

describe("what is shown of the answer", () => {
  it("shows the status and only the headers an agent acts on", async () => {
    const answer = await answerTo(
      new Response("{}", {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": "30",
          ETag: '"abc"',
          "X-RateLimit-Remaining": "0",
          "RateLimit-Reset": "12",
          "X-Rate-Limit-Limit": "60",
          "Set-Cookie": "sid=1",
          Server: "nginx",
          "X-OneCLI-Request-Id": "req-1",
          "X-Request-Id": "abc",
          "Cache-Control": "no-store",
          "Strict-Transport-Security": "max-age=1",
        },
      }),
    );
    expect(answer.status).toBe(429);
    expect(answer.headers.map(([name]) => name).sort()).toEqual([
      "content-type",
      "etag",
      "ratelimit-reset",
      "retry-after",
      "x-rate-limit-limit",
      "x-ratelimit-remaining",
    ]);
    expect(new Map(answer.headers).get("retry-after")).toBe("30");
  });

  it("never shows a cookie, the server or a header of the gateway's own", async () => {
    const response = new Response("{}", {
      headers: {
        Server: "nginx",
        "X-OneCLI-Decision": "blocked",
        "X-OneCLI-Service-Id": "svc-1",
      },
    });
    response.headers.append("set-cookie", "a=1");
    response.headers.append("set-cookie", "b=2");
    const answer = await answerTo(response);
    const names = answer.headers.map(([name]) => name);
    expect(names).not.toContain("set-cookie");
    expect(names).not.toContain("server");
    expect(names.filter((name) => name.startsWith("x-onecli-"))).toEqual([]);
  });

  it("reads why the gateway answered itself", async () => {
    const answer = await answerTo(
      new Response('{"error":"no_credential"}', {
        status: 403,
        headers: { "x-onecli-decision": "no_credential" },
      }),
    );
    expect(answer.decision).toBe("no_credential");
    expect(answer.status).toBe(403);
  });

  it("reads no decision on an answer the service gave", async () => {
    const answer = await answerTo(new Response("no", { status: 403 }));
    expect(answer.decision).toBeNull();
  });
});

describe("Location and Link", () => {
  const shownHeader = async (name: string, value: string) => {
    const answer = await answerTo(
      new Response(null, { status: 302, headers: { [name]: value } }),
    );
    return new Map(answer.headers).get(name);
  };

  it("turns the gateway's address in Location back to the service's own", async () => {
    expect(
      await shownHeader(
        "location",
        `${GATEWAY}/r/api.github.com/repositories/1?page=2`,
      ),
    ).toBe("https://api.github.com/repositories/1?page=2");
  });

  it("keeps the service's port", async () => {
    expect(
      await shownHeader("location", `${GATEWAY}/r/api.example.com:8443/next`),
    ).toBe("https://api.example.com:8443/next");
  });

  it("reads the gateway's address in any case of letters, and over plain http", async () => {
    expect(
      await shownHeader(
        "location",
        `HTTP://${GATEWAY_HOST.toUpperCase()}/r/cdn.example.net/File?X=1`,
      ),
    ).toBe("https://cdn.example.net/File?X=1");
  });

  it("reads the private address when that is the one called", async () => {
    settings.agentGateway.mockReturnValue({
      scheme: "http",
      address: "gateway.public.test:10255",
    });
    settings.privateUrl.mockReturnValue("http://gateway.internal:10255");
    expect(
      await shownHeader(
        "location",
        "http://gateway.internal:10255/r/api.github.com/next",
      ),
    ).toBe("https://api.github.com/next");
  });

  it.each([
    "https://elsewhere.example.com/r/api.github.com/next",
    `${GATEWAY}/other/api.github.com/next`,
    `${GATEWAY}:8443/r/api.github.com/next`,
    "next?page=2",
  ])("leaves %s alone: it is not the gateway's address form", async (value) => {
    expect(await shownHeader("location", value)).toBe(value);
  });

  // The gateway writes its whole address into what it rewrites
  // (`address_form.rs`, `rewrite_url`), so it sends no such path.
  it("leaves a path that starts with /r/ alone", async () => {
    expect(await shownHeader("location", "/r/api.github.com/next")).toBe(
      "/r/api.github.com/next",
    );
  });

  it("turns back each address of a Link, and keeps the rest of it", async () => {
    expect(
      await shownHeader(
        "link",
        [
          `<${GATEWAY}/r/api.github.com/items?page=2>; rel="next"`,
          `<${GATEWAY}/r/api.github.com/items?page=9>; rel="last"`,
          '<https://docs.example.com/paging>; rel="help"',
        ].join(", "),
      ),
    ).toBe(
      [
        '<https://api.github.com/items?page=2>; rel="next"',
        '<https://api.github.com/items?page=9>; rel="last"',
        '<https://docs.example.com/paging>; rel="help"',
      ].join(", "),
    );
  });
});

describe("the body", () => {
  it("shows a body under the cap whole, with no note", async () => {
    const answer = await answerTo(new Response('{"login":"octocat"}'));
    expect(answer).toMatchObject({ text: '{"login":"octocat"}', note: null });
  });

  it("puts together a body that arrives in pieces", async () => {
    const { body } = inPieces(bytes(3, "a"), bytes(2, "b"), bytes(1, "c"));
    const answer = await answerTo(new Response(body));
    expect(answer).toMatchObject({ text: "aaabbc", note: null });
  });

  it("does not cut a body of the cap exactly", async () => {
    const { body, state } = inPieces(bytes(MAX_REPLY_BYTES));
    const answer = await answerTo(new Response(body));
    expect(answer.text).toHaveLength(MAX_REPLY_BYTES);
    expect(answer.note).toBeNull();
    expect(state.dropped).toBe(false);
  });

  it("cuts a body over the cap, says so with its full size, and drops the rest unread", async () => {
    const full = MAX_REPLY_BYTES + 5000;
    const { body, state } = inPieces(bytes(full), bytes(10, "z"));
    const answer = await answerTo(
      new Response(body, { headers: { "content-length": String(full + 10) } }),
    );
    expect(answer.text).toBe("a".repeat(MAX_REPLY_BYTES));
    expect(answer.note).toBe(
      `The body was cut: the first ${MAX_REPLY_BYTES} bytes of ${full + 10} are shown. Ask the service for less.`,
    );
    expect(state.dropped).toBe(true);
  });

  it("cuts at the cap when the piece that crosses it is not the first", async () => {
    const { body } = inPieces(
      bytes(MAX_REPLY_BYTES - 2),
      bytes(2, "b"),
      bytes(1, "c"),
    );
    const answer = await answerTo(new Response(body));
    expect(answer.text).toBe(`${"a".repeat(MAX_REPLY_BYTES - 2)}bb`);
    expect(answer.note).toBe(
      `The body was cut: the first ${MAX_REPLY_BYTES} bytes are shown. Ask the service for less.`,
    );
  });

  it("names no full size for a body the service compressed", async () => {
    const { body } = inPieces(bytes(MAX_REPLY_BYTES + 1));
    const answer = await answerTo(
      new Response(body, {
        headers: { "content-length": "1200", "content-encoding": "gzip" },
      }),
    );
    expect(answer.note).toBe(
      `The body was cut: the first ${MAX_REPLY_BYTES} bytes are shown. Ask the service for less.`,
    );
  });

  it("leaves no broken character where the cut falls inside one", async () => {
    // The two bytes of the last character straddle the cap.
    const whole = new TextEncoder().encode(
      `${"a".repeat(MAX_REPLY_BYTES - 1)}é and more`,
    );
    const answer = await answerTo(new Response(inPieces(whole).body));
    expect(answer.text).toBe("a".repeat(MAX_REPLY_BYTES - 1));
    // The count is of what is shown: the half character is not in it.
    expect(answer.note).toBe(
      `The body was cut: the first ${MAX_REPLY_BYTES - 1} bytes are shown. Ask the service for less.`,
    );
  });

  it("shows a character that arrives in two pieces", async () => {
    const [first, second] = new TextEncoder().encode("é");
    if (first === undefined || second === undefined) {
      throw new Error("the character is two bytes");
    }
    const { body } = inPieces(
      Uint8Array.of(first),
      Uint8Array.of(second, 0x21),
    );
    const answer = await answerTo(new Response(body));
    expect(answer).toMatchObject({ text: "é!", note: null });
  });

  it("shows no text of a body that is not text, and says what it is", async () => {
    const answer = await answerTo(
      new Response(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0xff, 0x00), {
        headers: { "content-type": "image/png" },
      }),
    );
    expect(answer).toMatchObject({
      text: null,
      note: "The body is not text (image/png) and is not shown.",
    });
  });

  it("says a body that is not text has no content type when it names none", async () => {
    const { body } = inPieces(Uint8Array.of(0xff, 0xfe, 0xfd));
    const answer = await answerTo(new Response(body));
    expect(answer).toMatchObject({
      text: null,
      note: "The body is not text (no content type) and is not shown.",
    });
  });

  it.each([
    ["an answer with no body", () => new Response(null, { status: 204 })],
    ["an empty body", () => new Response("")],
    ["a body that ends at once", () => new Response(inPieces().body)],
  ])("shows no text and no note for %s", async (_name, response) => {
    const answer = await answerTo(response());
    expect(answer).toMatchObject({ text: null, note: null });
  });
});

describe("calls open at once", () => {
  it("refuses the call after the most a session may have open, and sends nothing", async () => {
    heldOpen();
    const sessionId = newSession();
    for (let n = 0; n < MAX_CALLS_AT_ONCE; n += 1) {
      void callThroughGateway(call({ sessionId }));
    }
    expect(fetchStub).toHaveBeenCalledTimes(MAX_CALLS_AT_ONCE);

    expect(await callThroughGateway(call({ sessionId }))).toEqual({
      kind: "busy",
    });
    expect(fetchStub).toHaveBeenCalledTimes(MAX_CALLS_AT_ONCE);
  });

  it("counts each session alone", async () => {
    const open = heldOpen();
    const sessionId = newSession();
    for (let n = 0; n < MAX_CALLS_AT_ONCE; n += 1) {
      void callThroughGateway(call({ sessionId }));
    }
    const other = callThroughGateway(call());
    open.at(-1)?.answer(new Response("ok"));
    expect(await other).toMatchObject({ kind: "answered" });
  });

  it("frees a place after an answer, a failure and a time limit", async () => {
    const open = heldOpen();
    const { runOut } = timeLimits();
    const sessionId = newSession();
    const first = Array.from({ length: MAX_CALLS_AT_ONCE }, () =>
      callThroughGateway(call({ sessionId })),
    );
    // Three ways a call is over, across the eight that are open.
    for (let n = 0; n < MAX_CALLS_AT_ONCE; n += 1) {
      if (n % 3 === 0) open[n]?.answer(new Response("ok"));
      if (n % 3 === 1) open[n]?.fail(new TypeError("fetch failed"));
      if (n % 3 === 2) runOut(n);
    }
    expect((await Promise.all(first)).map((result) => result.kind)).toEqual([
      "answered",
      "failed",
      "timed_out",
      "answered",
      "failed",
      "timed_out",
      "answered",
      "failed",
    ]);

    // Every place is free again: eight more go out, and the ninth does not.
    for (let n = 0; n < MAX_CALLS_AT_ONCE; n += 1) {
      void callThroughGateway(call({ sessionId }));
    }
    expect(fetchStub).toHaveBeenCalledTimes(2 * MAX_CALLS_AT_ONCE);
    expect(await callThroughGateway(call({ sessionId }))).toEqual({
      kind: "busy",
    });
  });

  it("frees a place when the body breaks while it is read", async () => {
    const sessionId = newSession();
    for (let n = 0; n < MAX_CALLS_AT_ONCE + 1; n += 1) {
      const body = new ReadableStream<Uint8Array>({
        pull: (controller) => controller.error(new Error("the line dropped")),
      });
      fetchStub.mockResolvedValueOnce(new Response(body));
      expect(await callThroughGateway(call({ sessionId }))).toEqual({
        kind: "failed",
      });
    }
  });
});

describe("a call with no answer", () => {
  it("gives each call 190 seconds, and says it timed out when they pass", async () => {
    heldOpen();
    const { asked, runOut } = timeLimits();
    const result = callThroughGateway(call());
    expect(asked).toHaveBeenCalledWith(CALL_TIMEOUT_MS);
    expect(CALL_TIMEOUT_MS).toBe(190_000);
    runOut(0);
    expect(await result).toEqual({ kind: "timed_out" });
    expect(warned).not.toHaveBeenCalled();
  });

  it("says it failed when the gateway is not reached, and logs no token", async () => {
    fetchStub.mockRejectedValueOnce(new TypeError("fetch failed"));
    const sessionId = newSession();
    expect(await callThroughGateway(call({ sessionId }))).toEqual({
      kind: "failed",
    });
    expect(warned).toHaveBeenCalledTimes(1);
    expect(warned).toHaveBeenCalledWith(
      { sessionId, reason: "TypeError" },
      "an MCP call did not reach the gateway",
    );
    expect(JSON.stringify(warned.mock.calls)).not.toContain(SESSION_TOKEN);
  });

  it("logs what is thrown that is no error as unknown", async () => {
    fetchStub.mockRejectedValueOnce("a string");
    expect(await callThroughGateway(call())).toEqual({ kind: "failed" });
    expect(warned).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "unknown" }),
      expect.any(String),
    );
  });

  it("says it failed and logs nothing when the caller hung up", async () => {
    heldOpen();
    const caller = new AbortController();
    const result = callThroughGateway(call({ signal: caller.signal }));
    caller.abort();
    expect(await result).toEqual({ kind: "failed" });
    expect(warned).not.toHaveBeenCalled();
  });

  it("passes the caller's hang-up on to the call it has open", async () => {
    heldOpen();
    const caller = new AbortController();
    const result = callThroughGateway(call({ signal: caller.signal }));
    const signal = fetchStub.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    caller.abort();
    expect(signal?.aborted).toBe(true);
    await result;
  });
});

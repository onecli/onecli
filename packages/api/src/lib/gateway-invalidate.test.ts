import { createServer } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A flush reads nothing from the database: any read here would throw.
vi.mock("@onecli/db", () => ({ db: {} }));

// Built here, 32 characters (the floor), so no key-shaped literal sits in
// the file.
const SECRET = "internal".repeat(4);
const env = {
  secret: SECRET,
  privateUrl: "http://gw-private" as string | null,
  /** Makes the address lookup itself fail, as a broken setting would. */
  broken: false,
};
vi.mock("./env", () => ({
  getGatewayPrivateUrl: () => {
    if (env.broken) throw new Error("bad setting: secret-in-text");
    return env.privateUrl;
  },
  get GATEWAY_INTERNAL_SECRET() {
    return env.secret;
  },
}));

const warn = vi.fn();
vi.mock("./logger", () => ({
  logger: { warn: (...a: unknown[]) => warn(...a) },
}));

type FetchArgs = [url: string, init: RequestInit];
const fetchMock = vi.fn<(...args: FetchArgs) => Promise<Response>>();

/** Every outgoing call, with its headers as plain lower-case pairs. */
const calls = () =>
  fetchMock.mock.calls.map(([url, init]) => ({
    url,
    method: init.method,
    headers: Object.fromEntries(
      Object.entries(init.headers as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    ),
    body:
      typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : null,
  }));

const DOOR = "http://gw-private/internal/cache/invalidate";

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response('{"invalidated":1}'));
  warn.mockReset();
  env.secret = SECRET;
  env.privateUrl = "http://gw-private";
  env.broken = false;
});
afterEach(() => vi.unstubAllGlobals());

describe("flushGatewayCache", () => {
  it("flushes a workspace through the gateway's door for the api", async () => {
    const { flushGatewayCache } = await import("./gateway-invalidate");
    await flushGatewayCache({ workspaceId: "vault-1" });
    expect(calls()).toEqual([
      {
        url: DOOR,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gateway-secret": SECRET,
        },
        body: { workspaceIds: ["vault-1"] },
      },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("flushes an organization through the same door, in one call", async () => {
    const { flushGatewayCache } = await import("./gateway-invalidate");
    await flushGatewayCache({ organizationId: "org-1" });
    expect(calls()).toEqual([
      expect.objectContaining({
        url: DOOR,
        body: { organizationId: "org-1" },
      }),
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("takes a scope and nothing of the caller: no call carries a person's header or a key", async () => {
    const { flushGatewayCache } = await import("./gateway-invalidate");
    await flushGatewayCache({ workspaceId: "vault-1" });
    await flushGatewayCache({ organizationId: "org-1" });

    expect(calls()).toHaveLength(2);
    for (const call of calls()) {
      // A flush has no request to read and no key to send, so it can only
      // carry what the api itself holds: its own secret.
      expect(call.url).toBe(DOOR);
      expect(Object.keys(call.headers).sort()).toEqual([
        "content-type",
        "x-gateway-secret",
      ]);
      expect(call.headers).not.toHaveProperty("authorization");
      expect(call.headers).not.toHaveProperty("cookie");
      expect(call.headers).not.toHaveProperty("x-workspace-id");
    }
    // The function's type is the other half: it accepts a scope only.
    expect(flushGatewayCache).toHaveLength(1);
  });

  it("sends nothing where the door is not set up, and says so with the id only", async () => {
    const { flushGatewayCache } = await import("./gateway-invalidate");
    for (const setup of [
      { secret: SECRET, privateUrl: null },
      { secret: "", privateUrl: "http://gw-private" },
      { secret: "   ", privateUrl: "http://gw-private" },
    ]) {
      warn.mockClear();
      Object.assign(env, setup);
      await flushGatewayCache({ workspaceId: "vault-1" });
      await flushGatewayCache({ organizationId: "org-1" });
      // There is no other way to the gateway: no call at all.
      expect(fetchMock, JSON.stringify(setup)).not.toHaveBeenCalled();
      expect(warn.mock.calls, JSON.stringify(setup)).toEqual([
        [
          { workspaceId: "vault-1" },
          "gateway cache flush skipped: no way to reach it",
        ],
        [
          { organizationId: "org-1" },
          "gateway cache flush skipped: no way to reach it",
        ],
      ]);
    }
    // Control: with the door set up again, the same call goes out.
    Object.assign(env, { secret: SECRET, privateUrl: "http://gw-private" });
    await flushGatewayCache({ workspaceId: "vault-1" });
    expect(calls().map((c) => c.url)).toEqual([DOOR]);
  });

  it("makes one call, logging ids only, when the gateway answers without confirming", async () => {
    const { flushGatewayCache } = await import("./gateway-invalidate");

    // Refused: an older gateway with no such route, or another secret.
    for (const status of [401, 404, 400, 503]) {
      fetchMock.mockClear();
      fetchMock.mockImplementationOnce(
        async () => new Response("no", { status }),
      );
      await flushGatewayCache({ workspaceId: "vault-1" });
      // One call to the door, and no second try by any other way.
      expect(
        calls().map((c) => c.url),
        String(status),
      ).toEqual([DOOR]);
      expect(warn).toHaveBeenLastCalledWith(
        { workspaceId: "vault-1", status },
        "gateway cache flush was refused",
      );
    }
    expect(warn).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  });

  it("does not follow a redirect: the secret stays at the address it was sent to", async () => {
    // Two real servers and the real fetch. The first stands where the
    // gateway's internal address is and answers with a redirect, once to
    // the second (another origin) and once to a path of its own (the same
    // origin, where `fetch` would keep the header).
    vi.unstubAllGlobals();
    const listen = (
      handler: Parameters<typeof createServer>[1],
    ): Promise<Server> =>
      new Promise((resolve) => {
        const server = createServer(handler);
        server.listen(0, "127.0.0.1", () => resolve(server));
      });
    const portOf = (server: Server): number =>
      (server.address() as AddressInfo).port;

    const elsewhere: IncomingHttpHeaders[] = [];
    const second = await listen((req, res) => {
      elsewhere.push(req.headers);
      res.end('{"invalidated":1}');
    });
    const atTheDoor: IncomingHttpHeaders[] = [];
    const landed: IncomingHttpHeaders[] = [];
    let status = 307;
    let location = "";
    const first = await listen((req, res) => {
      if (req.url === "/landed") {
        landed.push(req.headers);
        res.end('{"invalidated":1}');
        return;
      }
      atTheDoor.push(req.headers);
      res.writeHead(status, { location });
      res.end();
    });

    try {
      const { flushGatewayCache } = await import("./gateway-invalidate");
      env.privateUrl = `http://127.0.0.1:${String(portOf(first))}`;
      const targets = [
        `http://localhost:${String(portOf(second))}/internal/cache/invalidate`,
        `http://127.0.0.1:${String(portOf(first))}/landed`,
      ];
      for (location of targets) {
        for (status of [301, 302, 303, 307, 308]) {
          atTheDoor.length = 0;
          await flushGatewayCache({ workspaceId: "vault-1" });
          const at = `${String(status)} to ${location}`;
          // It reached the door, with the secret, once.
          // Soft, so a failure for one target does not hide the other's.
          expect
            .soft(
              atTheDoor.map((h) => h["x-gateway-secret"]),
              at,
            )
            .toEqual([SECRET]);
          // Neither address the redirect named was called at all.
          expect.soft(landed, at).toEqual([]);
          expect.soft(elsewhere, at).toEqual([]);
          // A redirect is an answer that does not confirm, like any other.
          expect(warn).toHaveBeenLastCalledWith(
            { workspaceId: "vault-1", status },
            "gateway cache flush was refused",
          );
          landed.length = 0;
          elsewhere.length = 0;
        }
      }
    } finally {
      first.close();
      second.close();
    }
  });

  it("makes one call, logging no error text, when the gateway gave no answer", async () => {
    const { flushGatewayCache } = await import("./gateway-invalidate");

    // A refused connection, and the 2 second limit running out.
    const timeout = new DOMException("timed out", "TimeoutError");
    for (const [failure, reason] of [
      [new TypeError(`fetch failed for ${SECRET}`), "TypeError"],
      [timeout, "TimeoutError"],
    ] as const) {
      fetchMock.mockClear();
      fetchMock.mockImplementationOnce(async () => {
        throw failure;
      });
      await flushGatewayCache({ organizationId: "org-1" });
      expect(calls().map((c) => c.url)).toEqual([DOOR]);
      expect(warn).toHaveBeenLastCalledWith(
        { organizationId: "org-1", reason },
        "gateway cache flush did not reach the gateway",
      );
    }

    // Nothing logged holds the secret or an error's text.
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain("fetch failed");
    expect(logged).not.toContain("timed out");
  });

  it("gives every call a limit, so a silent gateway cannot hold the write", async () => {
    const { flushGatewayCache } = await import("./gateway-invalidate");
    await flushGatewayCache({ workspaceId: "vault-1" });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.redirect).toBe("manual");
  });

  it("does not send a secret under 32 characters", async () => {
    const { flushGatewayCache } = await import("./gateway-invalidate");
    // 31 characters: the gateway would refuse it, so it never leaves.
    env.secret = "s".repeat(31);
    await flushGatewayCache({ workspaceId: "vault-1" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenLastCalledWith(
      { workspaceId: "vault-1" },
      "gateway cache flush skipped: no way to reach it",
    );

    // 32 characters: the door.
    env.secret = "s".repeat(32);
    await flushGatewayCache({ workspaceId: "vault-1" });
    expect(calls().map((c) => c.url)).toEqual([DOOR]);
    expect(calls()[0]?.headers["x-gateway-secret"]).toBe(env.secret);

    // Whitespace around the value does not count toward the 32.
    fetchMock.mockClear();
    env.secret = `  ${"s".repeat(31)}  \n`;
    await flushGatewayCache({ workspaceId: "vault-1" });
    expect(fetchMock).not.toHaveBeenCalled();
    // Nothing logged holds a secret, short or long.
    expect(JSON.stringify(warn.mock.calls)).not.toContain("sss");
  });

  it("warns at start only for a secret that is set and too short", async () => {
    const { warnIfInternalSecretTooShort } =
      await import("./gateway-invalidate");
    const lines: string[] = [];
    const log = { warn: (m: string) => lines.push(m) };
    const short = "hand-typed-secret-31-characters";
    expect(short).toHaveLength(31);
    env.secret = short;
    warnIfInternalSecretTooShort(log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("GATEWAY_INTERNAL_SECRET");
    expect(lines[0]).toContain("shorter than 32 characters");
    // Never the value, a part of it, or its length.
    expect(lines[0]).not.toContain(short);
    expect(lines[0]).not.toContain("hand-typed");
    expect(lines[0]).not.toContain("31");

    // Not set, blank, or long enough: nothing to say.
    for (const quiet of ["", "   ", "s".repeat(32), SECRET]) {
      env.secret = quiet;
      warnIfInternalSecretTooShort(log);
    }
    expect(lines).toHaveLength(1);
  });

  it("never rejects: no door, a gateway that is down, and a setting it cannot read", async () => {
    const { flushGatewayCache } = await import("./gateway-invalidate");
    fetchMock.mockImplementation(async () => {
      throw new Error("down");
    });
    // The door gives no answer.
    await expect(
      flushGatewayCache({ workspaceId: "vault-1" }),
    ).resolves.toBeUndefined();
    // No door.
    env.privateUrl = null;
    await expect(
      flushGatewayCache({ organizationId: "org-1" }),
    ).resolves.toBeUndefined();
    // The address cannot even be worked out.
    env.broken = true;
    fetchMock.mockClear();
    await expect(
      flushGatewayCache({ organizationId: "org-1" }),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenLastCalledWith(
      { organizationId: "org-1" },
      "gateway cache flush skipped: it could not be sent",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-in-text");
  });
});

describe("onAgentProfileChanged", () => {
  it("flushes the agent's vault through the door", async () => {
    const { onAgentProfileChanged } = await import("./gateway-invalidate");
    await onAgentProfileChanged("vault-1");
    expect(calls()).toEqual([
      expect.objectContaining({
        url: DOOR,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gateway-secret": SECRET,
        },
        body: { workspaceIds: ["vault-1"] },
      }),
    ]);
  });

  it("never rejects, with no door or a gateway that is down", async () => {
    const { onAgentProfileChanged } = await import("./gateway-invalidate");
    env.privateUrl = null;
    await expect(onAgentProfileChanged("vault-1")).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    env.privateUrl = "http://gw-private";
    fetchMock.mockRejectedValueOnce(new Error("down"));
    await expect(onAgentProfileChanged("vault-1")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

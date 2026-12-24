import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_PREFIX } from "../lib/api-surface";
import { SESSION_PAUSED_MESSAGE } from "../lib/openapi/route";
import type { recordRequestOrg } from "../lib/request-log";
import type {
  AgentSessionPrincipal,
  AgentSessionTokenStanding,
  agentSessionTokenStanding,
} from "../services/agent-session-auth";
import { MCP_VAULT_ROUTE } from "./addresses";
import { mcpEndpoint } from "./endpoint";
import type { ServeMcp } from "./server";

const stubs = vi.hoisted(() => ({
  standing: vi.fn<typeof agentSessionTokenStanding>(),
  recordOrg: vi.fn<typeof recordRequestOrg>(),
}));

vi.mock("../services/agent-session-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/agent-session-auth")>()),
  agentSessionTokenStanding: stubs.standing,
}));

vi.mock("../lib/request-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/request-log")>()),
  recordRequestOrg: stubs.recordOrg,
}));

const MCP = "https://mcp.onecli.test";
const VAULT = "abcdefghijklmnop";
const OTHER_VAULT = "0b9f6c1e-52aa-4c1d-9a3e-7d5b8e2f4a10";
const DOCUMENT = `${MCP}/.well-known/oauth-protected-resource/mcp`;
// Made here, so the file holds nothing shaped like a real token.
const SESSION_TOKEN = ["oc", "agent", "tokenid", "secret"].join("_");
const MANAGING_KEY = ["oc", "key", "keyid", "secret"].join("_");

const PRINCIPAL: AgentSessionPrincipal = {
  sessionId: "session-1",
  tokenId: "tokenid",
  organizationId: "org-1",
  vaultId: VAULT,
  expiresAt: null,
};

const WORKS: AgentSessionTokenStanding = { is: "works", principal: PRINCIPAL };

const SIGN_IN = "Sign in to connect to OneCLI.";
const OVER =
  "This connection is over, or the token is not one of OneCLI's. Connect again.";
const ANOTHER_VAULT =
  "This connection is for another vault. Connect to this one.";

const serve = vi.fn<ServeMcp>();
const fetchStub = vi.fn<typeof fetch>();

const app = new Hono();
// What the routes' own handler does with an error is `routes.test.ts`'s.
app.onError((_err, c) => c.text("broke", 500));
app.post(MCP_PREFIX, mcpEndpoint(serve));
app.post(MCP_VAULT_ROUTE, mcpEndpoint(serve));

/** A call to an endpoint. `authorization: null` sends no credential. */
const post = (authorization: string | null, path = MCP_PREFIX) =>
  app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorization === null ? {} : { authorization }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

const withToken = (path = MCP_PREFIX) => post(`Bearer ${SESSION_TOKEN}`, path);

/** A refusal at the door: its status, its challenge and its body. */
const refusalOf = async (res: Response) => ({
  status: res.status,
  challenge: res.headers.get("www-authenticate"),
  cache: res.headers.get("cache-control"),
  body: await res.json(),
});

beforeEach(() => {
  vi.stubEnv("API_URL", "https://api.onecli.test");
  vi.stubEnv("ONECLI_MCP_URL", MCP);
  vi.stubGlobal("fetch", fetchStub);
  fetchStub.mockReset();
  serve.mockReset().mockResolvedValue(new Response("served"));
  stubs.standing.mockReset().mockResolvedValue(null);
  stubs.recordOrg.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("a call with no credential of OneCLI's", () => {
  it.each([
    ["no Authorization header", null],
    ["another scheme", `Basic ${SESSION_TOKEN}`],
    ["a header with no token", "Bearer "],
    ["the token with no scheme", SESSION_TOKEN],
    [
      "a token that is not one of OneCLI's",
      "Bearer eyJhbGciOiJIUzI1NiJ9.e30.x",
    ],
  ])(
    "is told where to sign in, with no error in the challenge: %s",
    async (_name, authorization) => {
      expect(await refusalOf(await post(authorization))).toEqual({
        status: 401,
        challenge: `Bearer resource_metadata="${DOCUMENT}"`,
        cache: "no-store",
        body: { error: "invalid_token", error_description: SIGN_IN },
      });
      // Nothing was looked up: there was no token of ours to check.
      expect(stubs.standing).not.toHaveBeenCalled();
    },
  );
});

describe("a token that does not work", () => {
  const REFUSED = {
    status: 401,
    challenge: `Bearer error="invalid_token", resource_metadata="${DOCUMENT}"`,
    cache: "no-store",
    body: { error: "invalid_token", error_description: OVER },
  };

  it("is told to sign in again when no session has it", async () => {
    stubs.standing.mockResolvedValue(null);
    expect(await refusalOf(await withToken())).toEqual(REFUSED);
    expect(stubs.standing).toHaveBeenCalledWith(SESSION_TOKEN);
  });

  it("is told the same when its session is over, so the two cannot be told apart", async () => {
    stubs.standing.mockResolvedValue({ is: "over" });
    expect(await refusalOf(await withToken())).toEqual(REFUSED);
  });

  it("is told the same when it is a token of another kind", async () => {
    // The session check answers null for a key that is not a session's.
    expect(await refusalOf(await post(`Bearer ${MANAGING_KEY}`))).toEqual(
      REFUSED,
    );
    expect(stubs.standing).toHaveBeenCalledWith(MANAGING_KEY);
  });

  it("is refused with no challenge when its session is paused: signing in again would not help", async () => {
    stubs.standing.mockResolvedValue({ is: "paused" });
    expect(await refusalOf(await withToken())).toEqual({
      status: 403,
      challenge: null,
      cache: "no-store",
      body: {
        error: "access_denied",
        error_description: SESSION_PAUSED_MESSAGE,
      },
    });
  });
});

describe("a token that works", () => {
  beforeEach(() => stubs.standing.mockResolvedValue(WORKS));

  it("is served as its session, with the token it sent", async () => {
    await withToken();
    expect(serve).toHaveBeenCalledTimes(1);
    const [request, caller] = serve.mock.calls[0] ?? [];
    expect(caller).toEqual({ principal: PRINCIPAL, token: SESSION_TOKEN });
    expect(request?.method).toBe("POST");
    expect(new URL(request?.url ?? "").pathname).toBe(MCP_PREFIX);
    expect(await request?.json()).toMatchObject({ method: "tools/list" });
  });

  it.each(["bearer", "BEARER"])(
    "is served with its scheme written as %s",
    async (scheme) => {
      await post(`${scheme} ${SESSION_TOKEN}`);
      expect(stubs.standing).toHaveBeenCalledWith(SESSION_TOKEN);
      expect(serve.mock.calls[0]?.[1]).toEqual({
        principal: PRINCIPAL,
        token: SESSION_TOKEN,
      });
    },
  );

  it("gets the server's own answer, as it is", async () => {
    serve.mockResolvedValue(
      new Response("event: message\ndata: {}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream", "x-from": "serve" },
      }),
    );
    const res = await withToken();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("x-from")).toBe("serve");
    expect(res.headers.has("www-authenticate")).toBe(false);
    expect(await res.text()).toBe("event: message\ndata: {}\n\n");
  });

  it("takes spaces around the token", async () => {
    await post(`Bearer   ${SESSION_TOKEN}  `);
    expect(stubs.standing).toHaveBeenCalledWith(SESSION_TOKEN);
    expect(serve.mock.calls[0]?.[1].token).toBe(SESSION_TOKEN);
  });

  it("names the session's organization for the request log", async () => {
    await withToken();
    expect(stubs.recordOrg).toHaveBeenCalledTimes(1);
    expect(stubs.recordOrg.mock.calls[0]?.[1]).toBe(PRINCIPAL.organizationId);
  });
});

describe("a vault's own endpoint", () => {
  const VAULT_DOCUMENT = `${DOCUMENT}/${VAULT}`;

  it("names that vault's document in the challenge of a call with no credential", async () => {
    expect(await refusalOf(await post(null, `/mcp/${VAULT}`))).toMatchObject({
      status: 401,
      challenge: `Bearer resource_metadata="${VAULT_DOCUMENT}"`,
      body: { error: "invalid_token", error_description: SIGN_IN },
    });
  });

  it("names that vault's document in the challenge of a token that does not work", async () => {
    expect(await refusalOf(await withToken(`/mcp/${VAULT}`))).toMatchObject({
      status: 401,
      challenge: `Bearer error="invalid_token", resource_metadata="${VAULT_DOCUMENT}"`,
      body: { error_description: OVER },
    });
  });

  it("serves a token of that vault", async () => {
    stubs.standing.mockResolvedValue(WORKS);
    const res = await withToken(`/mcp/${VAULT}`);
    expect(res.status).toBe(200);
    expect(serve.mock.calls[0]?.[1]).toEqual({
      principal: PRINCIPAL,
      token: SESSION_TOKEN,
    });
  });

  it("refuses a working token of another vault, and names the vault of the address", async () => {
    stubs.standing.mockResolvedValue(WORKS);
    expect(await refusalOf(await withToken(`/mcp/${OTHER_VAULT}`))).toEqual({
      status: 401,
      challenge: `Bearer error="invalid_token", resource_metadata="${DOCUMENT}/${OTHER_VAULT}"`,
      cache: "no-store",
      body: { error: "invalid_token", error_description: ANOTHER_VAULT },
    });
    expect(serve).not.toHaveBeenCalled();
    expect(stubs.recordOrg).not.toHaveBeenCalled();
  });

  it("still refuses a paused session with no challenge", async () => {
    stubs.standing.mockResolvedValue({ is: "paused" });
    expect(await refusalOf(await withToken(`/mcp/${VAULT}`))).toMatchObject({
      status: 403,
      challenge: null,
      body: { error: "access_denied" },
    });
  });
});

/**
 * THE INVARIANT. The gateway blocks an address for five minutes after it
 * sends twenty wrong tokens in a minute, and every call this server makes
 * to the gateway comes from the same few addresses. So a token that did not
 * check out must stop at this door: were one passed on, anyone on the
 * internet could lock every chat app out by sending wrong tokens here.
 *
 * For each way a call is refused, nothing runs but the token check: the
 * server behind the door is not reached, and nothing leaves the machine.
 */
describe("a call that is refused goes no further than the door", () => {
  const mine = `Bearer ${SESSION_TOKEN}`;
  const refusals: [
    name: string,
    authorization: string | null,
    standing: AgentSessionTokenStanding | null,
    path: string,
    status: number,
  ][] = [
    ["no credential", null, null, "/mcp", 401],
    ["another scheme", `Basic ${SESSION_TOKEN}`, WORKS, "/mcp", 401],
    ["no token after the scheme", "Bearer ", WORKS, "/mcp", 401],
    ["a token that is not OneCLI's", "Bearer abc.def.ghi", WORKS, "/mcp", 401],
    ["a key of another kind", `Bearer ${MANAGING_KEY}`, null, "/mcp", 401],
    ["a token no session has", mine, null, "/mcp", 401],
    ["a session that is over", mine, { is: "over" }, "/mcp", 401],
    ["a session that is paused", mine, { is: "paused" }, "/mcp", 403],
    ["no credential, a vault's endpoint", null, null, `/mcp/${VAULT}`, 401],
    ["a token no session has, there", mine, null, `/mcp/${VAULT}`, 401],
    [
      "a session that is over, there",
      mine,
      { is: "over" },
      `/mcp/${VAULT}`,
      401,
    ],
    ["a paused session, there", mine, { is: "paused" }, `/mcp/${VAULT}`, 403],
    ["a token of another vault", mine, WORKS, `/mcp/${OTHER_VAULT}`, 401],
  ];

  it.each(refusals)(
    "%s: the server is not reached and nothing is sent",
    async (_name, authorization, standing, path, status) => {
      stubs.standing.mockResolvedValue(standing);
      const res = await post(authorization, path);
      expect(res.status).toBe(status);
      expect(serve).not.toHaveBeenCalled();
      expect(fetchStub).not.toHaveBeenCalled();
      expect(stubs.standing.mock.calls.length).toBeLessThanOrEqual(1);
      // The answer says nothing of the token it refused.
      expect(await res.text()).not.toContain("oc_");
    },
  );

  it("a token check that breaks reaches nothing either", async () => {
    stubs.standing.mockRejectedValue(new Error("the database is away"));
    const res = await withToken();
    expect(res.status).toBe(500);
    expect(serve).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

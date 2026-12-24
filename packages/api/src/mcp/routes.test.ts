import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../lib/logger";
import type {
  AgentSessionPrincipal,
  agentSessionTokenStanding,
} from "../services/agent-session-auth";
import type {
  redeemMcpAuthorizationCode,
  storeMcpAuthorization,
} from "../services/mcp-authorization-service";
import {
  authorizationServerDocument,
  protectedResourceDocument,
} from "./addresses";
import { mcpRoutes } from "./routes";

const stubs = vi.hoisted(() => ({
  standing: vi.fn<typeof agentSessionTokenStanding>(),
  store: vi.fn<typeof storeMcpAuthorization>(),
  redeem: vi.fn<typeof redeemMcpAuthorizationCode>(),
  canHash: vi.fn<() => boolean>(),
}));

vi.mock("../services/agent-session-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/agent-session-auth")>()),
  agentSessionTokenStanding: stubs.standing,
}));

vi.mock("../services/mcp-authorization-service", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../services/mcp-authorization-service")
  >()),
  storeMcpAuthorization: stubs.store,
  redeemMcpAuthorizationCode: stubs.redeem,
}));

vi.mock("../lib/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/credentials")>()),
  canHashCredentials: stubs.canHash,
}));

const MCP = "https://mcp.onecli.test";
const APP = "https://app.onecli.test";
// The two shapes a vault's id takes: 16 letters, and a UUID for an older one.
const VAULT = "abcdefghijklmnop";
const OLD_VAULT = "0b9f6c1e-52aa-4c1d-9a3e-7d5b8e2f4a10";
const WELL_KNOWN = "/.well-known/oauth-protected-resource/mcp";
const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const RETURN = "https://claude.ai/api/mcp/auth_callback";
// The pair of RFC 7636, appendix B.
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
// Made here, so the file holds nothing shaped like a real code or token.
const SESSION_TOKEN = ["oc", "agent", "tokenid", "secret"].join("_");
const CODE = ["one", "time", "code"].join("-");
const BROKEN = "connect ECONNREFUSED 10.0.0.5:5432 as example_user";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const principalOf = (vaultId: string): AgentSessionPrincipal => ({
  sessionId: "session-1",
  tokenId: "tokenid",
  organizationId: "org-1",
  vaultId,
  expiresAt: null,
});

const app = mcpRoutes("1.2.3");

/** One MCP message to an endpoint. `token: null` sends no credential. */
const post = (
  path: string,
  token: string | null = SESSION_TOKEN,
  routes = app,
) =>
  routes.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "a chat app", version: "1" },
      },
    }),
  });

/** The version the server behind an endpoint says it is. */
const servedVersion = async (res: Response) => {
  expect(res.status).toBe(200);
  const data = (await res.text())
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
  const message: unknown = JSON.parse(data.at(-1) ?? "null");
  const result = isRecord(message) ? message.result : null;
  const server = isRecord(result) ? result.serverInfo : null;
  return isRecord(server) ? server.version : undefined;
};

const authorizeAddress = () =>
  `/mcp/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: CLIENT,
    redirect_uri: RETURN,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "app-state-1",
    resource: `${MCP}/mcp`,
  })}`;

const postToken = () =>
  app.request("/mcp/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: CODE,
      code_verifier: VERIFIER,
      client_id: CLIENT,
    }),
  });

let logged = vi.spyOn(logger, "error");

beforeEach(() => {
  vi.stubEnv("API_URL", "https://api.onecli.test");
  vi.stubEnv("APP_URL", APP);
  vi.stubEnv("ONECLI_MCP_URL", MCP);
  logged = vi.spyOn(logger, "error").mockImplementation(() => {});
  vi.spyOn(logger, "warn").mockImplementation(() => {});
  stubs.standing.mockReset().mockResolvedValue(null);
  stubs.store.mockReset().mockResolvedValue({ id: "request-1" });
  stubs.redeem
    .mockReset()
    .mockResolvedValue({ token: SESSION_TOKEN, expiresInSeconds: 3600 });
  stubs.canHash.mockReset().mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the two documents an app finds the sign-in by", () => {
  it("answers the sign-in server's document, kept five minutes", async () => {
    const res = await app.request("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const body: unknown = await res.json();
    expect(body).toEqual(authorizationServerDocument());
    expect(body).toMatchObject({
      issuer: MCP,
      authorization_endpoint: `${MCP}/mcp/oauth/authorize`,
      token_endpoint: `${MCP}/mcp/oauth/token`,
    });
  });

  it("answers the main endpoint's document", async () => {
    const res = await app.request(WELL_KNOWN);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const body: unknown = await res.json();
    expect(body).toEqual(protectedResourceDocument(null));
    expect(body).toMatchObject({
      resource: `${MCP}/mcp`,
      authorization_servers: [MCP],
    });
  });

  it.each([
    ["16 lower case letters", VAULT],
    ["a UUID", OLD_VAULT],
  ])("answers the document of a vault whose id is %s", async (_name, id) => {
    const res = await app.request(`${WELL_KNOWN}/${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const body: unknown = await res.json();
    expect(body).toEqual(protectedResourceDocument(id));
    expect(body).toMatchObject({ resource: `${MCP}/mcp/${id}` });
  });

  it.each([
    ["capital letters", "ABCDEFGHIJKLMNOP"],
    ["65 characters", "a".repeat(65)],
    ["a dot", "vault.one"],
    ["a second segment", `${VAULT}/more`],
  ])("has no document for a vault id with %s", async (_name, id) => {
    expect((await app.request(`${WELL_KNOWN}/${id}`)).status).toBe(404);
  });

  it("reads no token to answer a document", async () => {
    await app.request("/.well-known/oauth-authorization-server");
    await app.request(WELL_KNOWN);
    await app.request(`${WELL_KNOWN}/${VAULT}`);
    expect(stubs.standing).not.toHaveBeenCalled();
  });
});

describe("a method that is not POST", () => {
  const paths = ["/mcp", "/mcp/", `/mcp/${VAULT}`, `/mcp/${OLD_VAULT}/`];
  const cases = paths.flatMap((path) =>
    ["GET", "DELETE", "PUT", "PATCH"].map((method) => [method, path] as const),
  );

  it.each(cases)("%s %s is told to use POST", async (method, path) => {
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${SESSION_TOKEN}` },
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: "invalid_request",
      error_description: "Use POST.",
    });
    // The token it came with is not looked up.
    expect(stubs.standing).not.toHaveBeenCalled();
  });
});

describe("the endpoints", () => {
  it("serves the main endpoint as the version this api was given", async () => {
    stubs.standing.mockResolvedValue({
      is: "works",
      principal: principalOf(VAULT),
    });
    expect(await servedVersion(await post("/mcp"))).toBe("1.2.3");
  });

  it("says its version is unknown when it was given none", async () => {
    stubs.standing.mockResolvedValue({
      is: "works",
      principal: principalOf(VAULT),
    });
    expect(
      await servedVersion(await post("/mcp", SESSION_TOKEN, mcpRoutes())),
    ).toBe("unknown");
  });

  it.each([VAULT, OLD_VAULT])(
    "serves the endpoint of the vault %s to a token of that vault",
    async (id) => {
      stubs.standing.mockResolvedValue({
        is: "works",
        principal: principalOf(id),
      });
      expect(await servedVersion(await post(`/mcp/${id}`))).toBe("1.2.3");
    },
  );

  it("a slash at the end is the same main endpoint", async () => {
    const refused = await post("/mcp/", null);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${MCP}${WELL_KNOWN}"`,
    );

    stubs.standing.mockResolvedValue({
      is: "works",
      principal: principalOf(VAULT),
    });
    expect(await servedVersion(await post("/mcp/"))).toBe("1.2.3");
  });

  it("a slash at the end is the same endpoint of a vault", async () => {
    const refused = await post(`/mcp/${VAULT}/`, null);
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${MCP}${WELL_KNOWN}/${VAULT}"`,
    );

    stubs.standing.mockResolvedValue({
      is: "works",
      principal: principalOf(OLD_VAULT),
    });
    // A token of another vault is refused there too.
    expect((await post(`/mcp/${VAULT}/`)).status).toBe(401);
    expect(await servedVersion(await post(`/mcp/${OLD_VAULT}/`))).toBe("1.2.3");
  });

  it.each([
    ["capital letters", "/mcp/ABCDEFGHIJKLMNOP"],
    ["65 characters", `/mcp/${"a".repeat(65)}`],
    ["a second segment", `/mcp/${VAULT}/tools`],
  ])("has no endpoint for a vault id with %s", async (_name, path) => {
    expect((await post(path)).status).toBe(404);
    expect(stubs.standing).not.toHaveBeenCalled();
  });
});

describe("the sign-in's two paths", () => {
  it("GET /mcp/oauth/authorize stores the request and sends the browser to the dashboard", async () => {
    const res = await app.request(authorizeAddress());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${APP}/authorize/request-1`);
    expect(stubs.store).toHaveBeenCalledTimes(1);
    expect(stubs.store.mock.calls[0]?.[0]).toMatchObject({
      clientId: CLIENT,
      redirectUri: RETURN,
      resourceVaultId: null,
    });
  });

  it("POST /mcp/oauth/token trades the code for the session's token", async () => {
    const res = await postToken();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      access_token: SESSION_TOKEN,
      token_type: "Bearer",
      expires_in: 3600,
    });
    expect(stubs.redeem).toHaveBeenCalledTimes(1);
    expect(stubs.redeem.mock.calls[0]?.[0]).toMatchObject({ code: CODE });
  });

  it("neither is read as the endpoint of a vault: no token is asked for", async () => {
    const authorized = await app.request(authorizeAddress());
    const traded = await postToken();
    for (const res of [authorized, traded]) {
      expect(res.status).not.toBe(401);
      expect(res.headers.has("www-authenticate")).toBe(false);
    }
    expect(stubs.standing).not.toHaveBeenCalled();
  });

  it.each([
    ["POST", "/mcp/oauth/authorize"],
    ["GET", "/mcp/oauth/token"],
  ])("%s %s is no path of the sign-in", async (method, path) => {
    const res = await app.request(path, { method });
    expect(res.status).toBe(404);
    expect(stubs.store).not.toHaveBeenCalled();
    expect(stubs.redeem).not.toHaveBeenCalled();
    expect(stubs.standing).not.toHaveBeenCalled();
  });
});

describe("an error thrown inside", () => {
  const SERVER_ERROR = {
    error: "server_error",
    error_description: "An unexpected error occurred.",
  };

  it.each([
    [
      "the token check of an endpoint",
      () => stubs.standing.mockRejectedValue(new Error(BROKEN)),
      () => post("/mcp"),
    ],
    [
      "the token check of a vault's endpoint",
      () => stubs.standing.mockRejectedValue(new Error(BROKEN)),
      () => post(`/mcp/${VAULT}`),
    ],
    [
      "the store of a sign-in request",
      () => stubs.store.mockRejectedValue(new Error(BROKEN)),
      () => app.request(authorizeAddress()),
    ],
    [
      "the trade of a code",
      () => stubs.redeem.mockRejectedValue(new Error(BROKEN)),
      () => postToken(),
    ],
  ])(
    "in %s is 500 in the OAuth shape, with no detail of the error",
    async (_name, breakIt, call) => {
      breakIt();
      const res = await call();
      expect(res.status).toBe(500);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await res.text();
      expect(JSON.parse(body)).toEqual(SERVER_ERROR);
      expect(body).not.toContain("ECONNREFUSED");
      expect(logged).toHaveBeenCalledWith(
        { err: expect.objectContaining({ message: BROKEN }) },
        "unhandled mcp error",
      );
    },
  );
});

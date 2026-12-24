import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PEER_ADDRESS_HEADER } from "../lib/auth-peer-address";
import { CREDENTIAL_PEPPER_MISSING_MESSAGE } from "../lib/credentials";
import type { storeMcpAuthorization } from "../services/mcp-authorization-service";
import { MCP_AUTHORIZE_PATH } from "./addresses";
import { authorize, readAuthorizeRequest } from "./authorize";

const stubs = vi.hoisted(() => ({
  store: vi.fn<typeof storeMcpAuthorization>(),
  canHash: vi.fn<() => boolean>(),
}));

vi.mock("../services/mcp-authorization-service", () => ({
  storeMcpAuthorization: stubs.store,
}));

vi.mock("../lib/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/credentials")>()),
  canHashCredentials: stubs.canHash,
}));

const API = "https://api.onecli.test";
const APP = "https://app.onecli.test";
const VAULT = "0b9f6c1e-52aa-4c1d-9a3e-7d5b8e2f4a10";
const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const RETURN = "https://claude.ai/api/mcp/auth_callback";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

/** A good request, with some parameters changed. null leaves one out. */
const asked = (changes: Record<string, string | null> = {}) => {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT,
    redirect_uri: RETURN,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "app-state-1",
    resource: `${API}/mcp`,
  });
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) params.delete(name);
    else params.set(name, value);
  }
  return params;
};

/** What a refused request is answered. Fails the test when it was taken. */
const refusalOf = (params: URLSearchParams) => {
  const answer = readAuthorizeRequest(params);
  if (answer.ok) throw new Error("the request was taken");
  return answer.error;
};

/** What a taken request holds. Fails the test when it was refused. */
const requestOf = (params: URLSearchParams) => {
  const answer = readAuthorizeRequest(params);
  if (!answer.ok) throw new Error(`refused: ${answer.description}`);
  return answer.request;
};

beforeEach(() => {
  vi.stubEnv("API_URL", API);
  vi.stubEnv("APP_URL", APP);
  vi.stubEnv("ONECLI_MCP_URL", "");
  stubs.store.mockReset();
  stubs.canHash.mockReset().mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("readAuthorizeRequest", () => {
  it("reads a good request", () => {
    expect(readAuthorizeRequest(asked())).toEqual({
      ok: true,
      request: {
        clientId: CLIENT,
        redirectUri: RETURN,
        state: "app-state-1",
        codeChallenge: CHALLENGE,
        resourceVaultId: null,
      },
    });
  });

  it.each([
    "response_type",
    "client_id",
    "redirect_uri",
    "code_challenge",
    "code_challenge_method",
    "state",
    "resource",
  ])("refuses %s sent twice, even with the same value", (name) => {
    const params = asked();
    params.append(name, params.get(name) ?? "");
    expect(readAuthorizeRequest(params)).toEqual({
      ok: false,
      error: "invalid_request",
      description: `Send ${name} once.`,
    });
  });

  it("does not mind a parameter it does not read sent twice", () => {
    const params = asked();
    params.append("scope", "a");
    params.append("scope", "b");
    expect(readAuthorizeRequest(params).ok).toBe(true);
  });

  it.each([
    ["none", null],
    ["token", "token"],
    ["code and more", "code id_token"],
    ["upper case", "CODE"],
  ])("refuses a response_type of %s", (_what, value) => {
    expect(refusalOf(asked({ response_type: value }))).toBe(
      "unsupported_response_type",
    );
  });

  it.each([
    ["none", null],
    ["a name, not an address", "my-app"],
    ["plain http", "http://app.example.com/client.json"],
    ["an address with no path", "https://app.example.com/"],
    ["an address with a fragment", `${CLIENT}#x`],
    ["an address not in its normal form", "https://CLAUDE.ai/oauth/x"],
  ])("refuses a client_id that is %s", (_what, value) => {
    expect(refusalOf(asked({ client_id: value }))).toBe("invalid_request");
  });

  it.each([
    ["none", null],
    ["plain http off this computer", "http://app.example.com/callback"],
    ["javascript:", "javascript:alert(1)"],
    ["an app's own scheme", "cursor://oauth/callback"],
    ["an address with a fragment", `${RETURN}#x`],
  ])("refuses a redirect_uri that is %s", (_what, value) => {
    expect(refusalOf(asked({ redirect_uri: value }))).toBe("invalid_request");
  });

  it("takes an http redirect_uri on this computer, with any port", () => {
    const redirectUri = "http://127.0.0.1:53124/callback";
    expect(requestOf(asked({ redirect_uri: redirectUri })).redirectUri).toBe(
      redirectUri,
    );
  });

  it.each([
    ["no challenge", { code_challenge: null }],
    ["a challenge of the wrong shape", { code_challenge: "too-short" }],
    ["no method", { code_challenge_method: null }],
    ["the plain method", { code_challenge_method: "plain" }],
    ["the method in lower case", { code_challenge_method: "s256" }],
  ])("refuses %s", (_what, changes) => {
    expect(refusalOf(asked(changes))).toBe("invalid_request");
  });

  it("takes a request with no state", () => {
    expect(requestOf(asked({ state: null })).state).toBeNull();
  });

  it("keeps an empty state as it came", () => {
    expect(requestOf(asked({ state: "" })).state).toBe("");
  });

  it("takes a state of 2048 characters, the longest", () => {
    const state = "s".repeat(2048);
    expect(requestOf(asked({ state })).state).toBe(state);
  });

  it("refuses a state of 2049 characters", () => {
    expect(readAuthorizeRequest(asked({ state: "s".repeat(2049) }))).toEqual({
      ok: false,
      error: "invalid_request",
      description: "state is too long.",
    });
  });

  it("reads no resource as the main address", () => {
    expect(requestOf(asked({ resource: null })).resourceVaultId).toBeNull();
  });

  it("reads a vault's address as that vault", () => {
    expect(
      requestOf(asked({ resource: `${API}/mcp/${VAULT}` })).resourceVaultId,
    ).toBe(VAULT);
  });

  it("reads a trailing slash on resource as the same address", () => {
    expect(
      requestOf(asked({ resource: `${API}/mcp/` })).resourceVaultId,
    ).toBeNull();
  });

  it.each([
    ["another server's", "https://mcp.example.com/mcp"],
    ["the API itself", `${API}/v2`],
    ["a vault id of other characters", `${API}/mcp/My_Vault`],
    ["a path under a vault's", `${API}/mcp/${VAULT}/more`],
    ["empty", ""],
  ])("refuses a resource that is %s", (_what, resource) => {
    expect(readAuthorizeRequest(asked({ resource }))).toEqual({
      ok: false,
      error: "invalid_target",
      description: "resource is not an MCP address of this server.",
    });
  });

  it("reads resource against ONECLI_MCP_URL when it is set", () => {
    vi.stubEnv("ONECLI_MCP_URL", "https://mcp.onecli.test");
    expect(
      requestOf(asked({ resource: `https://mcp.onecli.test/mcp/${VAULT}` }))
        .resourceVaultId,
    ).toBe(VAULT);
    expect(refusalOf(asked({ resource: `${API}/mcp` }))).toBe("invalid_target");
  });
});

describe("GET /mcp/oauth/authorize", () => {
  const ADDRESS = "203.0.113.7";
  const REQUEST_ID = "9c1b7a52-3f0e-4d2a-8b6c-1e5f7a9d0c34";
  const app = new Hono().get(MCP_AUTHORIZE_PATH, authorize);

  const open = (params: URLSearchParams) =>
    app.request(`${MCP_AUTHORIZE_PATH}?${params.toString()}`, {
      headers: { [PEER_ADDRESS_HEADER]: ADDRESS },
    });

  it("stores a good request and sends the browser to its dashboard page", async () => {
    stubs.store.mockResolvedValue({ id: REQUEST_ID });
    const res = await open(asked());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${APP}/authorize/${REQUEST_ID}`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(stubs.store).toHaveBeenCalledTimes(1);
    expect(stubs.store).toHaveBeenCalledWith(
      {
        clientId: CLIENT,
        redirectUri: RETURN,
        state: "app-state-1",
        codeChallenge: CHALLENGE,
        resourceVaultId: null,
      },
      ADDRESS,
    );
  });

  it("never sends the browser to the app's return address", async () => {
    stubs.store.mockResolvedValue({ id: REQUEST_ID });
    const res = await open(asked());
    expect(res.headers.get("location")).not.toContain("claude.ai");
  });

  it("answers a broken request in place, in OAuth's shape, and stores nothing", async () => {
    const res = await open(asked({ redirect_uri: "javascript:alert(1)" }));
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: "invalid_request",
      error_description:
        "redirect_uri must be an https address, or an http address on this computer.",
    });
    expect(stubs.store).not.toHaveBeenCalled();
  });

  it.each([
    ["unsupported_response_type", { response_type: "token" }],
    ["invalid_request", { code_challenge_method: "plain" }],
    ["invalid_target", { resource: "https://mcp.example.com/mcp" }],
  ])("answers %s with 400", async (error, changes) => {
    const res = await open(asked(changes));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error });
  });

  it("answers 429 with Retry-After when the address started too many", async () => {
    stubs.store.mockResolvedValue({ retryAfterSeconds: 1234 });
    const res = await open(asked());
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("1234");
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: "temporarily_unavailable",
      error_description:
        "Too many sign-ins were started from this network. Try again later.",
    });
  });

  it("answers 503 and stores nothing when this server cannot hash", async () => {
    stubs.canHash.mockReturnValue(false);
    const res = await open(asked());
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: "temporarily_unavailable",
      error_description: CREDENTIAL_PEPPER_MISSING_MESSAGE,
    });
    expect(stubs.store).not.toHaveBeenCalled();
  });

  it("checks the request before the server: a broken one is 400 with no pepper too", async () => {
    stubs.canHash.mockReturnValue(false);
    const res = await open(asked({ client_id: "my-app" }));
    expect(res.status).toBe(400);
  });
});

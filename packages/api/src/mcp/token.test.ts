import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CREDENTIAL_PEPPER_MISSING_MESSAGE } from "../lib/credentials";
import {
  McpGrantRefused,
  type redeemMcpAuthorizationCode,
} from "../services/mcp-authorization-service";
import { MCP_TOKEN_PATH } from "./addresses";
import { readTokenRequest, token } from "./token";

const stubs = vi.hoisted(() => ({
  redeem: vi.fn<typeof redeemMcpAuthorizationCode>(),
  canHash: vi.fn<() => boolean>(),
}));

vi.mock("../services/mcp-authorization-service", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../services/mcp-authorization-service")
  >()),
  redeemMcpAuthorizationCode: stubs.redeem,
}));

vi.mock("../lib/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/credentials")>()),
  canHashCredentials: stubs.canHash,
}));

const API = "https://api.onecli.test";
const VAULT = "0b9f6c1e-52aa-4c1d-9a3e-7d5b8e2f4a10";
const CLIENT = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const RETURN = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
// Made here, so the file holds nothing shaped like a real code or token.
const CODE = ["one", "time", "code"].join("-");
const SESSION_TOKEN = ["session", "token", "shown", "once"].join("-");

/** A good form, with some fields changed. null leaves one out. */
const form = (changes: Record<string, string | null> = {}) => {
  const fields = new URLSearchParams({
    grant_type: "authorization_code",
    code: CODE,
    code_verifier: VERIFIER,
    client_id: CLIENT,
  });
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) fields.delete(name);
    else fields.set(name, value);
  }
  return fields;
};

/** What a refused form is answered. Fails the test when it was taken. */
const refusalOf = (fields: URLSearchParams) => {
  const answer = readTokenRequest(fields);
  if (answer.ok) throw new Error("the request was taken");
  return answer.error;
};

/** What a taken form holds. Fails the test when it was refused. */
const tradeOf = (fields: URLSearchParams) => {
  const answer = readTokenRequest(fields);
  if (!answer.ok) throw new Error(`refused: ${answer.description}`);
  return answer.trade;
};

beforeEach(() => {
  vi.stubEnv("API_URL", API);
  vi.stubEnv("ONECLI_MCP_URL", "");
  stubs.redeem.mockReset();
  stubs.canHash.mockReset().mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("readTokenRequest", () => {
  it("reads a good form, with no return address and no resource", () => {
    expect(readTokenRequest(form())).toEqual({
      ok: true,
      trade: {
        code: CODE,
        codeVerifier: VERIFIER,
        clientId: CLIENT,
        redirectUri: null,
        resource: null,
      },
    });
  });

  it("carries the return address when the app sends it", () => {
    expect(tradeOf(form({ redirect_uri: RETURN })).redirectUri).toBe(RETURN);
  });

  it.each([
    "grant_type",
    "code",
    "code_verifier",
    "client_id",
    "redirect_uri",
    "resource",
  ])("refuses %s sent twice, even with the same value", (name) => {
    const fields = form({ redirect_uri: RETURN, resource: `${API}/mcp` });
    fields.append(name, fields.get(name) ?? "");
    expect(readTokenRequest(fields)).toEqual({
      ok: false,
      error: "invalid_request",
      description: `Send ${name} once.`,
    });
  });

  it("does not mind a parameter it does not read sent twice", () => {
    const fields = form();
    fields.append("scope", "a");
    fields.append("scope", "b");
    expect(readTokenRequest(fields).ok).toBe(true);
  });

  it("reads resource as the endpoint it names", () => {
    expect(tradeOf(form({ resource: `${API}/mcp` })).resource).toEqual({
      vaultId: null,
    });
    expect(tradeOf(form({ resource: `${API}/mcp/${VAULT}` })).resource).toEqual(
      { vaultId: VAULT },
    );
  });

  it.each([
    ["none", null],
    ["refresh_token", "refresh_token"],
    ["client_credentials", "client_credentials"],
    ["upper case", "AUTHORIZATION_CODE"],
  ])("refuses a grant_type of %s", (_what, value) => {
    expect(refusalOf(form({ grant_type: value }))).toBe(
      "unsupported_grant_type",
    );
  });

  it.each([
    ["no code", { code: null }],
    ["an empty code", { code: "" }],
    ["no client_id", { client_id: null }],
    ["an empty client_id", { client_id: "" }],
    ["no code_verifier", { code_verifier: null }],
    ["a code_verifier too short", { code_verifier: "a".repeat(42) }],
    ["a code_verifier too long", { code_verifier: "a".repeat(129) }],
    ["a code_verifier of other characters", { code_verifier: "+".repeat(43) }],
  ])("refuses %s", (_what, changes) => {
    expect(refusalOf(form(changes))).toBe("invalid_request");
  });

  it.each([
    ["another server's", "https://mcp.example.com/mcp"],
    ["a vault id of other characters", `${API}/mcp/My_Vault`],
    ["empty", ""],
  ])("refuses a resource that is %s", (_what, resource) => {
    expect(refusalOf(form({ resource }))).toBe("invalid_target");
  });
});

describe("POST /mcp/oauth/token", () => {
  const FORM = "application/x-www-form-urlencoded";
  const app = new Hono().post(MCP_TOKEN_PATH, token);

  const post = (
    fields: URLSearchParams,
    headers: Record<string, string> = { "content-type": FORM },
  ) =>
    app.request(MCP_TOKEN_PATH, {
      method: "POST",
      headers,
      body: fields.toString(),
    });

  it("trades a code for the session's token, never stored by a cache", async () => {
    stubs.redeem.mockResolvedValue({
      token: SESSION_TOKEN,
      expiresInSeconds: 2_592_000,
    });
    const res = await post(form({ redirect_uri: RETURN }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      access_token: SESSION_TOKEN,
      token_type: "Bearer",
      expires_in: 2_592_000,
    });
    expect(stubs.redeem).toHaveBeenCalledTimes(1);
    expect(stubs.redeem).toHaveBeenCalledWith({
      code: CODE,
      codeVerifier: VERIFIER,
      clientId: CLIENT,
      redirectUri: RETURN,
      resource: null,
    });
  });

  it("leaves expires_in out for a session with no end", async () => {
    stubs.redeem.mockResolvedValue({
      token: SESSION_TOKEN,
      expiresInSeconds: null,
    });
    const res = await post(form());
    expect(await res.json()).toEqual({
      access_token: SESSION_TOKEN,
      token_type: "Bearer",
    });
  });

  it("answers no refresh token", async () => {
    stubs.redeem.mockResolvedValue({
      token: SESSION_TOKEN,
      expiresInSeconds: 60,
    });
    const res = await post(form());
    expect(await res.json()).not.toHaveProperty("refresh_token");
  });

  it.each([
    "application/x-www-form-urlencoded; charset=UTF-8",
    "Application/X-WWW-Form-Urlencoded",
  ])("takes a content type of %s", async (contentType) => {
    stubs.redeem.mockResolvedValue({
      token: SESSION_TOKEN,
      expiresInSeconds: 60,
    });
    const res = await post(form(), { "content-type": contentType });
    expect(res.status).toBe(200);
  });

  it.each([
    ["JSON", { "content-type": "application/json" }],
    ["a multipart form", { "content-type": "multipart/form-data; boundary=x" }],
    ["plain text", { "content-type": "text/plain" }],
    [
      "a type that only starts as a form's",
      { "content-type": "application/x-www-form-urlencoded-not" },
    ],
  ])(
    "refuses a body posted as %s, and trades nothing",
    async (_what, headers) => {
      const res = await post(form(), headers);
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({
        error: "invalid_request",
        error_description: `Post the request as ${FORM}.`,
      });
      expect(stubs.redeem).not.toHaveBeenCalled();
    },
  );

  it("refuses a body with no content type", async () => {
    const res = await app.request(MCP_TOKEN_PATH, {
      method: "POST",
      body: new TextEncoder().encode(form().toString()),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
    expect(stubs.redeem).not.toHaveBeenCalled();
  });

  it.each([
    ["unsupported_grant_type", { grant_type: "refresh_token" }],
    ["invalid_request", { code_verifier: null }],
    ["invalid_target", { resource: "https://mcp.example.com/mcp" }],
  ])(
    "answers %s with 400, never stored, and trades nothing",
    async (error, changes) => {
      const res = await post(form(changes));
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toMatchObject({ error });
      expect(stubs.redeem).not.toHaveBeenCalled();
    },
  );

  it("answers a refused code invalid_grant, in the service's own words", async () => {
    stubs.redeem.mockRejectedValue(
      new McpGrantRefused("invalid_grant", "The code is not valid."),
    );
    const res = await post(form());
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: "invalid_grant",
      error_description: "The code is not valid.",
    });
  });

  it("answers a code approved for another address invalid_target", async () => {
    stubs.redeem.mockRejectedValue(
      new McpGrantRefused("invalid_target", "Approved for another address."),
    );
    const res = await post(form({ resource: `${API}/mcp` }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid_target",
      error_description: "Approved for another address.",
    });
  });

  it("answers 503 and trades nothing when this server cannot hash", async () => {
    stubs.canHash.mockReturnValue(false);
    const res = await post(form());
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: "temporarily_unavailable",
      error_description: CREDENTIAL_PEPPER_MISSING_MESSAGE,
    });
    expect(stubs.redeem).not.toHaveBeenCalled();
  });

  it("does not dress any other failure as an OAuth refusal", async () => {
    stubs.redeem.mockRejectedValue(new Error("the database is down"));
    // Hono's own handler logs what it turns into a 500.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await post(form());
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("the database is down");
  });

  it("does not read a client secret or an Authorization header", async () => {
    stubs.redeem.mockResolvedValue({
      token: SESSION_TOKEN,
      expiresInSeconds: 60,
    });
    const res = await post(form({ client_secret: "not-a-real-value" }), {
      "content-type": FORM,
      authorization: "Basic bm90OnJlYWw=",
    });
    expect(res.status).toBe(200);
    expect(JSON.stringify(stubs.redeem.mock.calls)).not.toContain(
      "not-a-real-value",
    );
  });
});

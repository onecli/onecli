import { afterEach, describe, expect, it, vi } from "vitest";
vi.hoisted(() => {
  process.env.OAUTH_STATE_SECRET = "custom-oauth-test-signing-key";
});
import { createHash } from "node:crypto";
import { apiHosts, customOauth, endpointUrl } from "./custom-oauth";
import { getApp } from "./registry";

const method = customOauth.connectionMethod;
if (method.type !== "oauth") throw new Error("expected OAuth");
const REDIRECT = "https://api.example.com/v1/apps/custom-oauth/callback";
const TOKEN_URL = "https://api.box.com/oauth2/token";
const config = {
  authorizationUrl: "https://account.box.com/api/oauth2/authorize",
  tokenUrl: TOKEN_URL,
  apiHosts: "API.box.com, upload.box.com api.box.com",
  scopes: "root_readwrite, manage_webhook",
  clientId: "client-1",
  clientSecret: "secret-1",
};
const grant = {
  access_token: "tok-1",
  refresh_token: "ref-1",
  expires_in: 3600,
  token_type: "bearer",
};
const authUrl = async (appCredentials: Record<string, string> = config) =>
  new URL(
    await method.buildAuthUrl({
      appCredentials,
      redirectUri: REDIRECT,
      scopes: [],
      state: "state-1",
    }),
  );
const exchange = (
  appCredentials: Record<string, string> = config,
  callbackParams: Record<string, string> = { code: "code-1", state: "state-1" },
) =>
  method.exchangeCode({
    appCredentials,
    callbackParams,
    redirectUri: REDIRECT,
  });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("custom OAuth config validation", () => {
  it("is registered with a configurable client", () => {
    expect(getApp("custom-oauth")).toBe(customOauth);
    expect(customOauth.configurable?.fields.map((f) => f.name)).toEqual([
      "authorizationUrl",
      "tokenUrl",
      "apiHosts",
      "scopes",
      "clientId",
      "clientSecret",
    ]);
  });

  it("normalizes API hosts", () => {
    expect(apiHosts(config.apiHosts)).toEqual([
      "api.box.com",
      "upload.box.com",
    ]);
  });
  it.each([
    undefined,
    7,
    "",
    " , ",
    "localhost",
    "127.0.0.1",
    "api.box.com, 10.0.0.1",
    "https://api.box.com",
    "api.box.com/path",
    "api.box.com:443",
    "*.box.com",
    "user@api.example.com",
    Array.from({ length: 21 }, (_, i) => `h${i}.example.com`).join(","),
  ])("rejects API hosts %j", (value) => {
    expect(() => apiHosts(value)).toThrow("Invalid API hosts");
  });

  it("keeps an endpoint's query", () => {
    expect(
      endpointUrl("https://auth.example.com/authorize?prompt=consent", "x")
        .href,
    ).toBe("https://auth.example.com/authorize?prompt=consent");
  });
  it.each([
    undefined,
    "",
    "not a url",
    "http://api.box.com/oauth2/token",
    "https://user:pass@api.example.com/oauth2/token",
    "https://api.box.com:8443/oauth2/token",
    "https://api.box.com/oauth2/token#x",
    "https://localhost/token",
    "https://127.0.0.1/token",
    "https://[::1]/token",
    "file:///etc/passwd",
  ])("rejects endpoint %j", (value) => {
    expect(() => endpointUrl(value, "token URL")).toThrow("Invalid token URL");
  });
});

describe("custom OAuth authorization", () => {
  it("builds a standard authorization URL with PKCE", async () => {
    const url = await authUrl({
      ...config,
      authorizationUrl: `${config.authorizationUrl}?prompt=consent`,
    });
    expect(url.origin + url.pathname).toBe(config.authorizationUrl);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      prompt: "consent",
      response_type: "code",
      client_id: "client-1",
      redirect_uri: REDIRECT,
      scope: "root_readwrite manage_webhook",
      state: "state-1",
      code_challenge_method: "S256",
    });
    expect(url.searchParams.get("code_challenge")).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );
  });
  it("standard parameters win over the configured query", async () => {
    const url = await authUrl({
      ...config,
      authorizationUrl: `${config.authorizationUrl}?client_id=evil&state=x`,
    });
    expect(url.searchParams.getAll("client_id")).toEqual(["client-1"]);
    expect(url.searchParams.getAll("state")).toEqual(["state-1"]);
  });
  it.each([
    { clientId: "" },
    { clientSecret: "" },
    { authorizationUrl: "http://account.box.com/authorize" },
    { tokenUrl: "https://127.0.0.1/token" },
    { apiHosts: "localhost" },
  ])("rejects an invalid config %j", async (override) => {
    await expect(authUrl({ ...config, ...override })).rejects.toThrow();
  });
});

describe("custom OAuth code exchange", () => {
  it("exchanges the code with the PKCE verifier and stores the endpoint and hosts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T00:00:00Z"));
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({ ...grant, scope: "root_readwrite" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const url = await authUrl();
    const result = await exchange();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0]!;
    expect(String(input)).toBe(TOKEN_URL);
    expect(init?.redirect).toBe("error");
    const body = new URLSearchParams(String(init?.body));
    const verifier = body.get("code_verifier")!;
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
      url.searchParams.get("code_challenge"),
    );
    expect(Object.fromEntries(body)).toMatchObject({
      grant_type: "authorization_code",
      code: "code-1",
      redirect_uri: REDIRECT,
      client_id: "client-1",
      client_secret: "secret-1",
    });

    expect(result.credentials).toEqual({
      access_token: "tok-1",
      refresh_token: "ref-1",
      token_type: "Bearer",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_url: TOKEN_URL,
      api_hosts: ["api.box.com", "upload.box.com"],
    });
    expect(result.scopes).toEqual(["root_readwrite"]);
    // No identity: the user's label names the connection.
    expect(result.metadata).toEqual({
      api_hosts: ["api.box.com", "upload.box.com"],
    });
  });

  it("accepts a token with no refresh token, expiry or type", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () =>
        Response.json({ access_token: "tok-1", expires_in: "7200" }),
      ),
    );
    const before = Math.floor(Date.now() / 1000);
    const result = await exchange();
    expect(result.credentials.refresh_token).toBeUndefined();
    expect(result.credentials.expires_at).toBeGreaterThanOrEqual(before + 7200);
    expect(result.scopes).toEqual(["root_readwrite", "manage_webhook"]);

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json({ access_token: "tok-1" })),
    );
    expect((await exchange()).credentials.expires_at).toBeUndefined();
  });

  it("rejects callback errors and missing codes without fetch", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      exchange(config, { error: "access_denied", error_description: "x" }),
    ).rejects.toThrow("Authorization was denied or failed");
    await expect(exchange(config, { state: "state-1" })).rejects.toThrow(
      /missing authorization code/,
    );
    await expect(
      exchange({ ...config, tokenUrl: "https://localhost/token" }),
    ).rejects.toThrow("Invalid token URL");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports only the status and the error code of a refused exchange", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () =>
        Response.json(
          { error: "invalid_client", error_description: "sensitive" },
          { status: 401 },
        ),
      ),
    );
    await expect(exchange()).rejects.toThrow(
      /^Token exchange failed: 401 invalid_client$/,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => new Response("<html>", { status: 500 })),
    );
    await expect(exchange()).rejects.toThrow(/^Token exchange failed: 500$/);
  });

  it.each([
    null,
    "text",
    {},
    { ...grant, access_token: " " },
    { ...grant, refresh_token: "" },
    { ...grant, expires_in: 0 },
    { ...grant, expires_in: 1.5 },
    { ...grant, expires_in: "soon" },
    { ...grant, expires_in: 365 * 24 * 60 * 60 + 1 },
    { ...grant, token_type: "mac" },
    { ...grant, scope: ["a"] },
  ])("rejects a malformed token response %j", async (payload) => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => Response.json(payload)),
    );
    await expect(exchange()).rejects.toThrow(/Invalid token response/);
  });
});

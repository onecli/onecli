import { afterEach, describe, expect, it, vi } from "vitest";
vi.hoisted(() => {
  process.env.OAUTH_STATE_SECRET = "custom-oauth-test-signing-key";
});
import { createHash } from "node:crypto";
import type { safeFetch } from "../lib/safe-fetch";

const network = vi.hoisted(() => ({ fetch: vi.fn<typeof safeFetch>() }));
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
    safeFetch: network.fetch,
  });

const respond = (payload: unknown, status = 200) =>
  network.fetch.mockResolvedValue({
    ok: true,
    status,
    body: JSON.stringify(payload),
  });

afterEach(() => {
  network.fetch.mockReset();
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
  it("posts the code with the PKCE verifier through the guarded fetcher", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T00:00:00Z"));
    respond({ ...grant, scope: "root_readwrite" });
    const url = await authUrl();
    const result = await exchange();

    expect(network.fetch).toHaveBeenCalledTimes(1);
    const [input, resolve, request] = network.fetch.mock.calls[0]!;
    expect(input).toBe(TOKEN_URL);
    // The default resolver: every address is checked, the checked one is
    // dialed, and a redirect is refused (see safe-fetch.test.ts).
    expect(resolve).toBeUndefined();
    expect(request?.method).toBe("POST");
    const body = new URLSearchParams(request?.body);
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
    respond({ access_token: "tok-1", expires_in: "7200" });
    const before = Math.floor(Date.now() / 1000);
    const result = await exchange();
    expect(result.credentials.refresh_token).toBeUndefined();
    expect(result.credentials.expires_at).toBeGreaterThanOrEqual(before + 7200);
    expect(result.scopes).toEqual(["root_readwrite", "manage_webhook"]);

    respond({ access_token: "tok-1" });
    expect((await exchange()).credentials.expires_at).toBeUndefined();
  });

  it("works with no scopes configured", async () => {
    const noScopes = { ...config, scopes: "" };
    expect((await authUrl(noScopes)).searchParams.has("scope")).toBe(false);
    respond({ access_token: "tok-1" });
    expect((await exchange(noScopes)).scopes).toEqual([]);
  });

  it("rejects callback errors and missing codes without fetch", async () => {
    await expect(
      exchange(config, { error: "access_denied", error_description: "x" }),
    ).rejects.toThrow("Authorization was denied or failed");
    await expect(exchange(config, { state: "state-1" })).rejects.toThrow(
      /missing authorization code/,
    );
    await expect(
      exchange({ ...config, tokenUrl: "https://localhost/token" }),
    ).rejects.toThrow("Invalid token URL");
    expect(network.fetch).not.toHaveBeenCalled();
  });

  it("reports the fetcher's own reason when it refuses the token URL", async () => {
    network.fetch.mockResolvedValue({
      ok: false,
      reason: "URL resolves to a private address",
    });
    await expect(exchange()).rejects.toThrow(
      /^Token exchange failed: URL resolves to a private address$/,
    );
  });

  it("reports only the status and a standard error code of a refused exchange", async () => {
    respond({ error: "invalid_client", error_description: "sensitive" }, 401);
    await expect(exchange()).rejects.toThrow(
      /^Token exchange failed: 401 invalid_client$/,
    );
    // A code RFC 6749 does not define is the provider's text.
    respond({ error: "see_https://evil.example/phish" }, 400);
    await expect(exchange()).rejects.toThrow(/^Token exchange failed: 400$/);
    network.fetch.mockResolvedValue({ ok: true, status: 500, body: "<html>" });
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
    respond(payload);
    await expect(exchange()).rejects.toThrow(/Invalid token response/);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
vi.hoisted(() => {
  process.env.OAUTH_STATE_SECRET = "neon-test-signing-key";
});
import { neon } from "./neon";
import { pkceChallenge, pkceVerifier } from "./oauth/pkce";
import { getAppPermissionDefinition } from "./app-permissions";
import { pathMatches } from "../lib/path-match";

const method = neon.connectionMethod;
if (method.type !== "oauth") throw new Error("neon must be oauth");

const REDIRECT = "https://api.example.com/v1/apps/neon/callback";
const creds = { clientId: "neon-client", clientSecret: "neon-secret" };
const exchange = (
  callbackParams: Record<string, string> = { code: "c-1", state: "st-1" },
) =>
  method.exchangeCode({
    appCredentials: creds,
    callbackParams,
    redirectUri: REDIRECT,
  });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

afterEach(() => vi.unstubAllGlobals());

describe("neon oauth", () => {
  it("builds the oauth2.neon.tech authorize URL with PKCE and refresh scopes", async () => {
    const url = new URL(
      await method.buildAuthUrl({
        appCredentials: creds,
        redirectUri: REDIRECT,
        scopes: method.defaultScopes ?? [],
        state: "st-1",
      }),
    );
    expect(url.origin + url.pathname).toBe(
      "https://oauth2.neon.tech/oauth2/auth",
    );
    expect(url.searchParams.get("client_id")).toBe("neon-client");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(url.searchParams.get("state")).toBe("st-1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(
      await pkceChallenge(await pkceVerifier("st-1")),
    );
    const scopes = url.searchParams.get("scope")?.split(" ") ?? [];
    // Neon only issues a refresh token when both offline scopes are asked for.
    expect(scopes).toEqual(
      expect.arrayContaining([
        "offline",
        "offline_access",
        "urn:neoncloud:projects:read",
      ]),
    );
  });

  it("rejects a missing client ID", async () => {
    await expect(
      Promise.resolve().then(() =>
        method.buildAuthUrl({
          appCredentials: {},
          redirectUri: REDIRECT,
          scopes: [],
          state: "st-1",
        }),
      ),
    ).rejects.toThrow("Neon OAuth client ID not configured");
  });

  it("exchanges the code with client_secret_post + PKCE verifier and records the user", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json({
          access_token: "at-1",
          refresh_token: "rt-1",
          expires_in: 3599,
          scope: "openid offline offline_access urn:neoncloud:projects:read",
          token_type: "bearer",
        }),
      )
      .mockResolvedValueOnce(
        json({
          id: "u-1",
          email: "alex@example.com",
          login: "alex",
          name: "Alex",
          last_name: "Kim",
          image: "https://avatar.example.com/a.png",
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await exchange();

    const [tokenUrl, init] = fetchMock.mock.calls[0]!;
    expect(tokenUrl).toBe("https://oauth2.neon.tech/oauth2/token");
    // client_secret_post: no Basic header, credentials in the body.
    expect(init.headers.Authorization).toBeUndefined();
    const body = new URLSearchParams(init.body);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("c-1");
    expect(body.get("redirect_uri")).toBe(REDIRECT);
    expect(body.get("code_verifier")).toBe(await pkceVerifier("st-1"));
    expect(body.get("client_id")).toBe("neon-client");
    expect(body.get("client_secret")).toBe("neon-secret");

    const [userUrl, userInit] = fetchMock.mock.calls[1]!;
    expect(userUrl).toBe("https://console.neon.tech/api/v2/users/me");
    expect(userInit.headers.Authorization).toBe("Bearer at-1");

    expect(result.credentials).toMatchObject({
      access_token: "at-1",
      refresh_token: "rt-1",
    });
    expect(result.credentials.expires_at).toBeGreaterThan(
      Math.floor(Date.now() / 1000),
    );
    expect(result.scopes).toEqual([
      "openid",
      "offline",
      "offline_access",
      "urn:neoncloud:projects:read",
    ]);
    expect(result.metadata).toEqual({
      username: "alex@example.com",
      name: "Alex Kim",
      email: "alex@example.com",
      avatarUrl: "https://avatar.example.com/a.png",
      userId: "u-1",
    });
  });

  it("falls back to the requested scopes when the token response has none", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(json({ access_token: "at-1" }))
        .mockResolvedValueOnce(json({}, 500)),
    );
    const result = await exchange();
    expect(result.scopes).toEqual(method.defaultScopes);
    expect(result.metadata).toEqual({});
  });

  it("surfaces authorization errors and a failed token exchange", async () => {
    await expect(
      exchange({ error: "invalid_scope", error_description: "nope" }),
    ).rejects.toThrow("Neon authorization error: invalid_scope (nope)");
    await expect(exchange({ code: "c-1" })).rejects.toThrow(
      "Neon callback missing state parameter",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response("bad", { status: 400 })),
    );
    await expect(exchange()).rejects.toThrow("Neon token exchange failed: 400");
  });

  it("describes every non-identity scope it requests", () => {
    const described = new Set(method.permissions?.map((p) => p.scope));
    for (const scope of method.defaultScopes ?? []) {
      if (["openid", "offline", "offline_access"].includes(scope)) continue;
      expect(described.has(scope), scope).toBe(true);
    }
  });
});

describe("neon permission catalog", () => {
  const def = getAppPermissionDefinition("neon");
  const reads = def?.groups.find((g) => g.category === "read")?.tools ?? [];

  const readToolsFor = (path: string) =>
    reads.filter((t) => pathMatches(path, t.pathPattern)).map((t) => t.id);

  it("is registered", () => {
    expect(def?.provider).toBe("neon");
  });

  it.each([
    ["/api/v2/projects", "list_projects"],
    ["/api/v2/projects/abc", "get_project"],
    ["/api/v2/projects/abc/branches", "list_branches"],
    ["/api/v2/projects/abc/branches/br-1", "get_branch"],
    ["/api/v2/projects/abc/branches/br-1/roles", "list_roles"],
    ["/api/v2/projects/abc/branches/br-1/databases", "list_databases"],
    ["/api/v2/projects/abc/endpoints", "list_endpoints"],
  ])("%s is the %s read tool", (path, tool) => {
    expect(readToolsFor(path)).toEqual([tool]);
  });

  it.each([
    "/api/v2/projects/abc/connection_uri",
    "/api/v2/projects/abc/branches/br-1/roles/neondb_owner/reveal_password",
    "/api/v2/organizations/org-1/api_keys",
    "/api/v2/api_keys",
  ])("no read tool reaches the credential-returning GET %s", (path) => {
    expect(readToolsFor(path)).toEqual([]);
  });
});

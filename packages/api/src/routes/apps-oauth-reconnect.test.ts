import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import type { ApiEnv } from "../types";

/**
 * The OAuth callback, and which account a consent lands on: a new one, an
 * existing one matched by name, or the one an explicit Reconnect names. A
 * connect adds the service to the vault and to no agent session: a person
 * adds it to a session, or allows the request that asked for it.
 */

const keys = await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(false);
  process.env.SECRET_ENCRYPTION_KEY = "test-oauth-state-secret";
  process.env.OAUTH_STATE_SECRET = "test-oauth-state-secret";
  // A key is found by its hash, and a hash needs the pepper. A test
  // value, in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
  // Made here, so the database stand-in below can read it: it is built
  // before the rest of this file runs.
  const { oldKeyToken } = await import("../testing/old-key");
  return { workspace: oldKeyToken("e3") };
});

const WORKSPACE_KEY = keys.workspace;

vi.mock("@onecli/db", async () => {
  const { mockedOldKeys } = await import("../testing/old-key-mock");
  return {
    Prisma: {},
    db: {
      // The key's row holds its hash. The real sign-in code finds it.
      managingKey: mockedOldKeys([
        {
          key: keys.workspace,
          userId: "user-1",
          organizationId: "org-1",
          workspaceId: "ws-1",
        },
      ]),
      // The key's person is an active member of its organization.
      organizationMember: {
        findFirst: async () => ({ userId: "user-1" }),
      },
      workspace: {
        findUnique: async () => ({ id: "ws-1", organizationId: "org-1" }),
        findFirst: async () => ({ id: "ws-1", organizationId: "org-1" }),
      },
      user: {
        findUnique: async () => ({ email: "admin@example.com" }),
      },
    },
  };
});

vi.mock("../providers/access-check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/access-check")>()),
  canUseVault: async () => true,
}));

vi.mock("../apps/registry", () => ({
  getApp: (id: string) =>
    id === "keyapp"
      ? {
          id,
          name: "Key app",
          connectionMethod: {
            type: "api_key",
            fields: [{ name: "apiKey", label: "API Key" }],
            // A key like `w1:…` names its account and its workspace.
            resolveMetadata: async ({ apiKey = "" }) => {
              const [workspaceId, rest] = apiKey.split(":");
              return rest
                ? {
                    email: "sam@acme.com",
                    workspaceId,
                    workspaceName: `Space ${workspaceId}`,
                  }
                : null;
            },
          },
        }
      : id === "mail" || id === "boards"
        ? {
            id,
            name: id === "mail" ? "Mail" : "Boards",
            connectionMethod: {
              type: "oauth",
              // Boards answers in the address's fragment, as Trello does.
              ...(id === "boards" && {
                fragmentCallback: { paramName: "token" },
              }),
              defaultScopes: ["read"],
              buildAuthUrl: async () => "https://provider.example/auth",
              exchangeCode: async ({
                callbackParams,
              }: {
                callbackParams: Record<string, string>;
              }) => {
                // A provider's own refusal comes back as it was said. With
                // neither that nor a code, the exchange itself fails.
                if (callbackParams.error) throw new Error(callbackParams.error);
                if (!callbackParams.code) throw new Error("No code: a@b.c");
                return {
                  credentials: { access_token: "tok" },
                  scopes: ["read"],
                  metadata: { email: "Alex@Example.com" },
                };
              },
            },
          }
        : undefined,
  getApps: () => [],
}));

vi.mock("../apps/resolve-credentials", () => ({
  resolveAppCredentials: async () =>
    calls.configured
      ? {
          values: { clientId: "cid", clientSecret: "cs" },
          appConfigId: "cfg-1",
        }
      : null,
}));

const calls = vi.hoisted(() => ({
  existing: [] as {
    id: string;
    label: string;
    status?: string;
    connectedAt?: Date;
    metadata?: Record<string, unknown>;
  }[],
  reconnected: [] as string[],
  created: 0,
  labels: [] as (string | undefined)[],
  configured: true,
  saveFails: false,
}));

vi.mock("../services/connection-service", () => ({
  listConnections: async () => [],
  listConnectionsByProvider: async () => calls.existing,
  createConnection: async (
    _scope: unknown,
    _app: string,
    _credentials: unknown,
    options: { label?: string },
  ) => {
    if (calls.saveFails) throw new Error("no room");
    calls.created += 1;
    calls.labels.push(options.label);
    return { id: "conn-new", label: null };
  },
  reconnectConnection: async (_scope: unknown, id: string) => {
    if (calls.saveFails) throw new Error("write failed");
    calls.reconnected.push(id);
    return { id };
  },
  linkConnectionToAppConfig: async () => undefined,
  findInstallationConnection: async () => null,
}));

vi.mock("../lib/gateway-invalidate", () => ({
  flushGatewayCache: async () => undefined,
}));

import { createApiApp } from "../app";
import { initProductEvents } from "../providers/hooks/product-events";

/** What the build is told of each connect. */
const told = {
  vaultCreated: vi.fn(),
  serviceConnected: vi.fn(),
  serviceReconnected: vi.fn(),
  serviceConnectFailed: vi.fn(),
};
const MAIL = { userId: "user-1", vaultId: "ws-1", service: { app: "mail" } };

describe("OAuth callback onto an existing connection", () => {
  let app: Hono<ApiEnv>;

  beforeAll(() => {
    app = createApiApp({ getSession: async () => null });
  });

  beforeEach(() => {
    calls.existing = [];
    calls.reconnected.length = 0;
    calls.created = 0;
    calls.labels.length = 0;
    calls.configured = true;
    calls.saveFails = false;
    vi.clearAllMocks();
    initProductEvents(told);
  });

  /** The signed state an authorize leg hands the provider. */
  const authorized = async (query = "", provider = "mail") => {
    const authorize = await app.request(
      `/v1/apps/${provider}/authorize${query}`,
      {
        headers: {
          authorization: `Bearer ${WORKSPACE_KEY}`,
          host: "api.example.com",
        },
      },
    );
    expect(authorize.status).toBe(302);
    return decodeURIComponent(
      /oauth_state=([^;]+)/.exec(
        authorize.headers.get("set-cookie") ?? "",
      )![1]!,
    );
  };

  const connect = async (query = "") => {
    const state = await authorized(query);
    const callback = await app.request(
      `/v1/apps/mail/callback?code=abc&state=${encodeURIComponent(state)}`,
      { headers: { host: "api.example.com" } },
    );
    expect(callback.status).toBe(302);
    const location = callback.headers.get("location") ?? "";
    expect(location).toContain("status=success");
    return new URL(location);
  };

  it.each([
    { name: "fresh", existing: false, reconnect: false },
    { name: "duplicate", existing: true, reconnect: false },
    { name: "reconnect", existing: true, reconnect: true },
  ])(
    "direct $name returns only the authoritative ID and fresh marker",
    async ({ existing, reconnect }) => {
      // An unnamed key is named after its app, the duplicate key it matches.
      calls.existing = existing ? [{ id: "conn-old", label: "Key app" }] : [];
      const res = await app.request("/v1/apps/keyapp/connect", {
        method: "POST",
        headers: {
          authorization: `Bearer ${WORKSPACE_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          fields: { apiKey: "secret-never-returned" },
          ...(reconnect ? { connectionId: "conn-old" } : {}),
        }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        success: true,
        connectionId: existing ? "conn-old" : "conn-new",
        ...(!existing ? { connection: { id: "conn-new", label: null } } : {}),
      });
      expect(calls.created).toBe(existing ? 0 : 1);
      expect(calls.reconnected).toEqual(existing ? ["conn-old"] : []);
    },
  );

  // Keys connected before were all named "API Key". A new unnamed key is
  // named after its app, so it never overwrites such a row's credentials: it
  // is added beside it.
  it("a new unnamed key leaves an older 'API Key' row alone", async () => {
    calls.existing = [{ id: "conn-old", label: "API Key" }];
    const res = await app.request("/v1/apps/keyapp/connect", {
      method: "POST",
      headers: {
        authorization: `Bearer ${WORKSPACE_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ fields: { apiKey: "secret-never-returned" } }),
    });
    expect(res.status).toBe(200);
    expect(calls.created).toBe(1);
    expect(calls.reconnected).toEqual([]);
  });

  it("a key of a second workspace is added beside the first", async () => {
    const add = (apiKey: string) =>
      app.request("/v1/apps/keyapp/connect", {
        method: "POST",
        headers: {
          authorization: `Bearer ${WORKSPACE_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ fields: { apiKey }, another: true }),
      });
    calls.existing = [
      {
        id: "conn-old",
        label: "sam@acme.com",
        metadata: { email: "sam@acme.com", workspaceId: "w1" },
      },
    ];
    expect((await add("w2:secret")).status).toBe(200);
    expect(calls.labels).toEqual(["sam@acme.com (Space w2)"]);
    expect(calls.reconnected).toEqual([]);
    // The first one's key again only refreshes it.
    expect((await add("w1:secret")).status).toBe(200);
    expect(calls.created).toBe(1);
    expect(calls.reconnected).toEqual(["conn-old"]);
  });

  it("a vault connect creates the account", async () => {
    calls.existing = [{ id: "conn-other", label: "sam@example.com" }];
    const back = await connect();
    expect(calls.created).toBe(1);
    expect(calls.reconnected).toEqual([]);
    // The dashboard's page reads the vault under this name, and no other.
    expect(back.pathname).toBe("/app-connect/mail");
    expect(back.searchParams.get("connected")).toBe("conn-new");
    expect(back.searchParams.get("vaultId")).toBe("ws-1");
    expect(back.searchParams.has("workspaceId")).toBe(false);
  });

  it("a fresh connect matching an account by name refreshes that account", async () => {
    calls.existing = [{ id: "conn-old", label: "alex@example.com" }];
    await connect();
    expect(calls.reconnected).toEqual(["conn-old"]);
    expect(calls.created).toBe(0);
  });

  it("says when the account chosen for a new connect is in the vault", async () => {
    calls.existing = [
      { id: "conn-old", label: "alex@example.com", status: "connected" },
    ];
    const back = await connect();
    expect(calls.created).toBe(0);
    expect(Object.fromEntries(back.searchParams)).toEqual({
      status: "success",
      same: "1",
      connectionId: "conn-old",
      vaultId: "ws-1",
    });
    // One that was signed out works again now: that is a reconnect.
    calls.existing = [
      { id: "conn-old", label: "alex@example.com", status: "expired" },
    ];
    expect((await connect()).searchParams.has("same")).toBe(false);
  });

  it.each([
    "Key app",
    // Renamed: a label that differs in case or spaces is the same one.
    " key APP ",
  ])(
    "keeps a second unnamed key beside %j when one more was asked for",
    async (label) => {
      calls.existing = [{ id: "conn-old", label }];
      const res = await app.request("/v1/apps/keyapp/connect", {
        method: "POST",
        headers: {
          authorization: `Bearer ${WORKSPACE_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ fields: { apiKey: "k" }, another: true }),
      });
      expect(res.status).toBe(200);
      expect(calls.reconnected).toEqual([]);
      expect(calls.labels).toEqual(["Key app 2"]);
    },
  );

  it.each([
    { typed: "Key app", held: "Key app", kept: "Key app 2" },
    { typed: "work", held: "Work", kept: "work 2" },
  ])(
    "one more key typed as $typed never replaces the one that has the name",
    async ({ typed, held, kept }) => {
      calls.existing = [{ id: "conn-old", label: held }];
      const res = await app.request("/v1/apps/keyapp/connect", {
        method: "POST",
        headers: {
          authorization: `Bearer ${WORKSPACE_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          fields: { apiKey: "k" },
          label: typed,
          another: true,
        }),
      });
      expect(res.status).toBe(200);
      expect(calls.reconnected).toEqual([]);
      expect(calls.labels).toEqual([kept]);
    },
  );

  it("an explicit Reconnect only refreshes credentials", async () => {
    calls.existing = [{ id: "conn-old", label: "alex@example.com" }];
    await connect("?connectionId=conn-old");
    expect(calls.reconnected).toEqual(["conn-old"]);
    expect(calls.created).toBe(0);
  });

  // A provider can call back twice: once with the code, which connects, and
  // once with an error. The second is answered as the success it follows.
  it("a second, failed callback after a connect names the new service and its vault", async () => {
    const state = await authorized();
    calls.existing = [
      {
        id: "conn-just",
        label: "alex@example.com",
        status: "connected",
        connectedAt: new Date(),
      },
    ];
    const callback = await app.request(
      `/v1/apps/mail/callback?error=server_error&state=${encodeURIComponent(state)}`,
      { headers: { host: "api.example.com" } },
    );
    expect(callback.status).toBe(302);
    const back = new URL(callback.headers.get("location") ?? "");
    expect(back.pathname).toBe("/app-connect/mail");
    expect(back.searchParams.get("status")).toBe("success");
    expect(back.searchParams.get("connected")).toBe("conn-just");
    expect(back.searchParams.get("vaultId")).toBe("ws-1");
    expect(back.searchParams.has("workspaceId")).toBe(false);
    expect(calls.created).toBe(0);
  });

  // Two accounts in a row, and the second is not finished: the first one is
  // not what this sign-in added.
  it.each(["access_denied", "server_error"])(
    "a sign-in that ends in %s right after another account was added fails",
    async (error) => {
      calls.existing = [
        {
          id: "conn-first",
          label: "alex@example.com",
          status: "connected",
          connectedAt: new Date(Date.now() - 5_000),
        },
      ];
      const state = await authorized("?session=ses_1-A");
      const callback = await app.request(
        `/v1/apps/mail/callback?error=${error}&state=${encodeURIComponent(state)}`,
        { headers: { host: "api.example.com" } },
      );
      const back = new URL(callback.headers.get("location") ?? "");
      expect(back.searchParams.get("status")).toBe("error");
      expect(back.searchParams.has("connected")).toBe(false);
      expect(back.searchParams.get("another")).toBe("1");
    },
  );

  const callback = async (state: string, query: string) => {
    const res = await app.request(
      `/v1/apps/mail/callback?${query}&state=${encodeURIComponent(state)}`,
      { headers: { host: "api.example.com" } },
    );
    expect(res.status).toBe(302);
    return new URL(res.headers.get("location") ?? "").searchParams.get(
      "status",
    );
  };

  it("tells the build of a new service, and of no other connect", async () => {
    await connect();
    expect(told.serviceConnected).toHaveBeenCalledExactlyOnceWith(
      MAIL,
      expect.any(Date),
    );
    expect(told.serviceReconnected).not.toHaveBeenCalled();
    calls.existing = [
      {
        id: "conn-old",
        label: "alex@example.com",
        status: "connected",
        connectedAt: new Date(),
      },
    ];
    // The same account again, a reconnect, and a provider's late error.
    await connect();
    await connect("?connectionId=conn-old");
    const state = await authorized();
    calls.existing = [{ ...calls.existing[0]!, connectedAt: new Date() }];
    expect(await callback(state, "error=server_error")).toBe("success");
    expect(told.serviceConnected).toHaveBeenCalledTimes(1);
    // The first two were stored again. The late error stored nothing.
    expect(told.serviceReconnected.mock.calls).toEqual([[MAIL], [MAIL]]);
    expect(told.serviceConnectFailed).not.toHaveBeenCalled();
  });

  it.each([
    ["error=access_denied", "consent", "access_denied"],
    ["error=Alex+said+no", "consent", "provider_error"],
    ["other=1", "exchange", "exchange_failed"],
  ])("a callback with %s tells of one failure", async (query, stage, code) => {
    expect(await callback(await authorized(), query)).toBe("error");
    expect(told.serviceConnectFailed).toHaveBeenCalledExactlyOnceWith(MAIL, {
      stage,
      code,
    });
    expect(told.serviceConnected).not.toHaveBeenCalled();
  });

  // Only the cookie says whose connect it is: the provider returns no state.
  it("tells of a refusal that came back in the address's fragment", async () => {
    const state = await authorized("", "boards");
    const visit = (query: string) =>
      app.request(`/v1/apps/boards/callback${query}`, {
        headers: {
          host: "api.example.com",
          cookie: `oauth_state=${encodeURIComponent(state)}`,
        },
      });
    expect((await visit("")).status).toBe(200);
    expect(told.serviceConnectFailed).not.toHaveBeenCalled();
    expect((await visit("?error=access_denied")).status).toBe(302);
    expect(told.serviceConnectFailed).toHaveBeenCalledExactlyOnceWith(
      { ...MAIL, service: { app: "boards" } },
      { stage: "consent", code: "access_denied" },
    );
  });

  it("tells of an app that is not set up, and of a refused write", async () => {
    const state = await authorized();
    calls.configured = false;
    expect(await callback(state, "code=abc")).toBe("error");
    calls.configured = true;
    calls.saveFails = true;
    expect(await callback(state, "code=abc")).toBe("error");
    expect(told.serviceConnectFailed.mock.calls).toEqual([
      [MAIL, { stage: "exchange", code: "not_configured" }],
      [MAIL, { stage: "save", code: "save_failed" }],
    ]);
  });

  it("reports one save failure when a reconnect cannot be stored", async () => {
    const state = await authorized("?connectionId=conn-old");
    calls.saveFails = true;
    expect(await callback(state, "code=abc")).toBe("error");
    expect(told.serviceConnectFailed).toHaveBeenCalledExactlyOnceWith(MAIL, {
      stage: "save",
      code: "save_failed",
    });
    expect(told.serviceConnected).not.toHaveBeenCalled();
  });

  it("tells of a failed reconnect, but nothing of a state nobody signed", async () => {
    const state = await authorized("?connectionId=conn-old");
    expect(await callback(state, "error=access_denied")).toBe("error");
    expect(await callback("forged", "error=access_denied")).toBe("error");
    expect(told.serviceConnectFailed).toHaveBeenCalledExactlyOnceWith(MAIL, {
      stage: "consent",
      code: "access_denied",
    });
  });

  // An agent's link names the session that asked. A connect hands it on to
  // the page it ends on, where a person decides, and does nothing with it.
  describe("the agent session of a connect link", () => {
    it("comes back with the new account", async () => {
      const back = await connect("?session=ses_1-A");
      expect(back.searchParams.get("connected")).toBe("conn-new");
      expect(back.searchParams.get("session")).toBe("ses_1-A");
    });

    it("comes back on a second, failed callback too", async () => {
      const state = await authorized("?session=ses_1-A");
      calls.existing = [
        {
          id: "conn-just",
          label: "alex@example.com",
          status: "connected",
          connectedAt: new Date(),
        },
      ];
      const callback = await app.request(
        `/v1/apps/mail/callback?error=server_error&state=${encodeURIComponent(state)}`,
        { headers: { host: "api.example.com" } },
      );
      const back = new URL(callback.headers.get("location") ?? "");
      expect(back.searchParams.get("session")).toBe("ses_1-A");
    });

    it("is left out when the link named none", async () => {
      expect((await connect()).searchParams.has("session")).toBe(false);
    });

    // The vault had the account, signed out, or the person picked one it had
    // already. The session that asked still does not have it.
    it.each([
      ["signed in again", "&connectionId=conn-old"],
      ["the consent matched by name", ""],
    ])(
      "comes back with an account that was there and %s, never as a new one",
      async (_how, query) => {
        calls.existing = [{ id: "conn-old", label: "alex@example.com" }];
        const back = await connect(`?session=ses_1-A${query}`);
        expect(calls.reconnected).toEqual(["conn-old"]);
        expect(Object.fromEntries(back.searchParams)).toEqual({
          status: "success",
          connectionId: "conn-old",
          vaultId: "ws-1",
          session: "ses_1-A",
        });
      },
    );

    it("changes nothing for a reconnect no session asked for", async () => {
      calls.existing = [{ id: "conn-old", label: "alex@example.com" }];
      const back = await connect("?connectionId=conn-old");
      expect(Object.fromEntries(back.searchParams)).toEqual({
        status: "success",
      });
    });

    // Cancelled at the app. Try again must connect to the same vault.
    it.each([
      ["a new account", "", { another: "1" }],
      [
        "an account to sign in again",
        "&connectionId=conn-old",
        { connectionId: "conn-old" },
      ],
    ])(
      "comes back with the vault when the sign-in of %s fails",
      async (_what, query, account) => {
        const state = await authorized(`?session=ses_1-A${query}`);
        const callback = await app.request(
          `/v1/apps/mail/callback?error=access_denied&state=${encodeURIComponent(state)}`,
          { headers: { host: "api.example.com" } },
        );
        const back = new URL(callback.headers.get("location") ?? "");
        expect(Object.fromEntries(back.searchParams)).toEqual({
          status: "error",
          message: "access_denied",
          reason: "cancelled",
          vaultId: "ws-1",
          session: "ses_1-A",
          ...account,
        });
        expect(calls.created).toBe(0);
        expect(calls.reconnected).toEqual([]);
      },
    );

    it.each([
      "../../o/o2",
      "a b",
      "//evil.example",
      "<script>",
      "s".repeat(65),
    ])(
      "is dropped when it is not an id of ours (%j), and the connect goes on",
      async (session) => {
        const back = await connect(`?${new URLSearchParams({ session })}`);
        expect(calls.created).toBe(1);
        expect(back.searchParams.get("connected")).toBe("conn-new");
        expect(back.searchParams.has("session")).toBe(false);
      },
    );

    it("cannot be put in or changed on the way back", async () => {
      const state = await authorized();
      const callback = await app.request(
        `/v1/apps/mail/callback?code=abc&session=ses_other&state=${encodeURIComponent(state)}`,
        { headers: { host: "api.example.com" } },
      );
      const back = new URL(callback.headers.get("location") ?? "");
      expect(back.searchParams.get("connected")).toBe("conn-new");
      expect(back.searchParams.has("session")).toBe(false);
    });
  });

  // The address once took `session_id`, to add the new account to an agent
  // session. Nothing reads it now: a connect never changes a session.
  it("session_id on the address is not read", async () => {
    await connect("?session_id=session-of-another-vault");
    expect(calls.created).toBe(1);
  });
});

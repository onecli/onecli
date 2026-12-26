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
      // No access profile holds this vault: no app default to write.
      accessProfileVault: { findUnique: async () => null },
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
          },
        }
      : id === "mail"
        ? {
            id,
            name: "Mail",
            connectionMethod: {
              type: "oauth",
              defaultScopes: ["read"],
              buildAuthUrl: async () => "https://provider.example/auth",
              exchangeCode: async () => ({
                credentials: { access_token: "tok" },
                scopes: ["read"],
                metadata: { email: "Alex@Example.com" },
              }),
            },
          }
        : undefined,
  getApps: () => [],
}));

vi.mock("../apps/resolve-credentials", () => ({
  resolveAppCredentials: async () => ({
    values: { clientId: "cid", clientSecret: "cs" },
    appConfigId: "cfg-1",
  }),
}));

const calls = vi.hoisted(() => ({
  existing: [] as {
    id: string;
    label: string;
    status?: string;
    connectedAt?: Date;
  }[],
  reconnected: [] as string[],
  created: 0,
}));

vi.mock("../services/connection-service", () => ({
  listConnections: async () => [],
  listConnectionsByProvider: async () => calls.existing,
  createConnection: async () => {
    calls.created += 1;
    return { id: "conn-new", label: null };
  },
  reconnectConnection: async (_scope: unknown, id: string) => {
    calls.reconnected.push(id);
    return { id };
  },
  linkConnectionToAppConfig: async () => undefined,
  findInstallationConnection: async () => null,
}));

vi.mock("../services/app-config-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/app-config-service")>()),
  // The settings-changed check reads the row under a lock: the pg proof.
  withUnchangedAppConfig: async (
    _scope: unknown,
    _id: string,
    _values: unknown,
    _fields: unknown,
    write: () => Promise<unknown>,
  ) => write(),
}));

vi.mock("../lib/gateway-invalidate", () => ({
  flushGatewayCache: async () => undefined,
}));

import { createApiApp } from "../app";

describe("OAuth callback onto an existing connection", () => {
  let app: Hono<ApiEnv>;

  beforeAll(() => {
    app = createApiApp({ getSession: async () => null });
  });

  beforeEach(() => {
    calls.existing = [];
    calls.reconnected.length = 0;
    calls.created = 0;
  });

  /** The signed state an authorize leg hands the provider. */
  const authorized = async (query = "") => {
    const authorize = await app.request(`/v1/apps/mail/authorize${query}`, {
      headers: {
        authorization: `Bearer ${WORKSPACE_KEY}`,
        host: "api.example.com",
      },
    });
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

  // The address once took `session_id`, to add the new account to an agent
  // session. Nothing reads it now: a connect never changes a session.
  it("session_id on the address is not read", async () => {
    await connect("?session_id=session-of-another-vault");
    expect(calls.created).toBe(1);
  });
});

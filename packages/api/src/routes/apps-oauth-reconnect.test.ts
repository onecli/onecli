import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import type { ApiEnv } from "../types";

/**
 * The OAuth callback, and who the connection it lands on is on for. The
 * connecting agent (`agent_id` at /authorize) rides the SIGNED state to the
 * callback, which turns a created connection on for it, and a fresh connect
 * that matches an existing account by name too. An explicit Reconnect of one
 * connection never grants anything: it only refreshes credentials. A foreign
 * agent is refused at /authorize, before any state is signed.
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
      // The connecting-agent fence's lookup: only "agent-1" is ws-1's.
      agent: {
        findFirst: async ({
          where,
        }: {
          where: { id: string; workspaceId: string };
        }) =>
          where.id === "agent-1" && where.workspaceId === "ws-1"
            ? { id: "agent-1" }
            : null,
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
  existing: [] as { id: string; label: string }[],
  reconnected: [] as string[],
  created: 0,
  granted: [] as {
    workspaceId: string;
    connectionId: string;
    agentId: string | undefined;
    userId: string | null;
  }[],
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

// The real fence (`resolveConnectingAgent`, over the db mock above); only the
// grant itself is recorded.
vi.mock("../services/agent-connect-grant-service", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../services/agent-connect-grant-service")
    >();
  return {
    ...actual,
    grantConnectingAgent: async (
      workspaceId: string,
      connectionId: string,
      agentId: string | undefined,
      userId: string | null,
    ) => {
      calls.granted.push({ workspaceId, connectionId, agentId, userId });
    },
  };
});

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
    calls.granted.length = 0;
  });

  const connect = async (query = "") => {
    const authorize = await app.request(`/v1/apps/mail/authorize${query}`, {
      headers: {
        authorization: `Bearer ${WORKSPACE_KEY}`,
        host: "api.example.com",
      },
    });
    expect(authorize.status).toBe(302);
    const state = decodeURIComponent(
      /oauth_state=([^;]+)/.exec(
        authorize.headers.get("set-cookie") ?? "",
      )![1]!,
    );
    const callback = await app.request(
      `/v1/apps/mail/callback?code=abc&state=${encodeURIComponent(state)}`,
      { headers: { host: "api.example.com" } },
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toContain("status=success");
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
      if (reconnect) expect(calls.granted).toEqual([]);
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

  it("a workspace connect creates the account and grants nobody", async () => {
    calls.existing = [{ id: "conn-other", label: "sam@example.com" }];
    await connect();
    expect(calls.created).toBe(1);
    expect(calls.granted).toEqual([
      {
        workspaceId: "ws-1",
        connectionId: "conn-new",
        agentId: undefined,
        userId: "user-1",
      },
    ]);
  });

  it("a connect from an agent turns the new account on for that agent", async () => {
    await connect("?agent_id=agent-1");
    expect(calls.created).toBe(1);
    expect(calls.granted).toEqual([
      {
        workspaceId: "ws-1",
        connectionId: "conn-new",
        agentId: "agent-1",
        userId: "user-1",
      },
    ]);
  });

  it("a fresh connect matching an account by name turns it on for the connecting agent", async () => {
    calls.existing = [{ id: "conn-old", label: "alex@example.com" }];
    await connect("?agent_id=agent-1");
    expect(calls.reconnected).toEqual(["conn-old"]);
    expect(calls.created).toBe(0);
    expect(calls.granted).toEqual([
      {
        workspaceId: "ws-1",
        connectionId: "conn-old",
        agentId: "agent-1",
        userId: "user-1",
      },
    ]);
  });

  it("an explicit Reconnect only refreshes credentials", async () => {
    calls.existing = [{ id: "conn-old", label: "alex@example.com" }];
    await connect("?connectionId=conn-old&agent_id=agent-1");
    expect(calls.reconnected).toEqual(["conn-old"]);
    expect(calls.granted).toEqual([]);
  });

  it("refuses a connecting agent outside the workspace before signing a state", async () => {
    const authorize = await app.request(
      "/v1/apps/mail/authorize?agent_id=agent-of-another-workspace",
      {
        headers: {
          authorization: `Bearer ${WORKSPACE_KEY}`,
          host: "api.example.com",
        },
      },
    );
    expect(authorize.status).toBe(404);
    expect(authorize.headers.get("set-cookie") ?? "").not.toContain(
      "oauth_state=",
    );
  });

  it("refuses an organization connect that names an agent, like every connect door", async () => {
    const authorize = await app.request(
      "/v1/apps/mail/authorize?_org=org-1&agent_id=agent-1",
      {
        headers: {
          authorization: `Bearer ${WORKSPACE_KEY}`,
          host: "api.example.com",
        },
      },
    );
    expect(authorize.status).toBe(400);
    expect(authorize.headers.get("set-cookie") ?? "").not.toContain(
      "oauth_state=",
    );
  });
});

/**
 * Connecting a remote MCP server from its URL, over the REAL `/v2` and `/v1`
 * routes on real PostgreSQL. Only the server being connected is a stand-in: every
 * request to it goes through `mcpHttp.request`, replaced here.
 *
 *  1. A URL OneCLI must not connect is refused before anything is asked.
 *  2. POST mcp-servers discovers the sign-in, registers a client, stores it
 *     and audits it. A second POST registers a new client on the same row.
 *  3. GET authorize sends the browser on with PKCE, the resource and a
 *     signed state, bound to this browser by a cookie.
 *  4. GET callback finishes nothing for a state it did not sign, another
 *     browser's, a cancelled sign-in or another issuer's answer.
 *  5. A good callback stores the token as a service the gateway can inject
 *     and renew by itself. A second sign-in is a second service.
 *  6. Connecting a service again replaces its token and adds no service.
 *  7. Another organization's server, service and vault are refused.
 *  8. A person who lost the vault since the sign-in started stores nothing.
 *  9. A sign-in keeps the client it started with, and a client the server
 *     refuses is forgotten, so the next sign-in registers a new one.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof.js";
import type { ResourceHooks } from "../providers/hooks/resource-hooks";
import type { SafeRequest, SafeRequestResult } from "../lib/safe-fetch";

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: ReturnType<typeof import("../app").createApiApp>;
let openCredentials: (id: string) => Promise<Record<string, unknown>>;

const P = "remotemcp-";
const ORG = `${P}org`;
const VAULT = `${P}vault`;
const OWNER = `${P}owner`;
const OTHER_ORG = `${P}other-org`;
const OTHER_VAULT = `${P}other-vault`;
const OTHER_SERVER = `${P}other-server`;
const OTHER_CONNECTION = `${P}other-connection`;
const SELF_URL = "https://api.remotemcp.test";
const GATEWAY = "http://gateway.remotemcp.test";
const DOOR_SECRET = `${P}door-`.repeat(3);

const SERVER = "https://mcp.remotemcp.example/mcp";
const ISSUER = "https://auth.remotemcp.example";
const CALLBACK = `${SELF_URL}/v1/apps/remote-mcp/callback`;

const fetchMock = vi.fn(async () => new Response("{}", { status: 404 }));

// ── The stand-in server ────────────────────────────────────────────────
interface Asked {
  url: string;
  request: SafeRequest | undefined;
}
const asked: Asked[] = [];
let tokenNumber = 0;
let clientNumber = 0;
/** The client the stand-in's token endpoint refuses as unknown. */
let droppedClient: string | null = null;
const lastClient = () => `proof-client-${clientNumber}`;

const answer = (status: number, body: unknown): SafeRequestResult => ({
  ok: true,
  status,
  body: typeof body === "string" ? body : JSON.stringify(body),
  header: () => null,
});

const server = async (
  url: string,
  request?: SafeRequest,
): Promise<SafeRequestResult> => {
  asked.push({ url, request });
  if (url === SERVER) {
    return answer(401, "");
  }
  if (
    url ===
    "https://mcp.remotemcp.example/.well-known/oauth-protected-resource/mcp"
  ) {
    return answer(200, {
      resource: SERVER,
      authorization_servers: [ISSUER],
      scopes_supported: ["read"],
    });
  }
  if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
    return answer(200, {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      registration_endpoint: `${ISSUER}/register`,
      code_challenge_methods_supported: ["S256"],
    });
  }
  if (url === `${ISSUER}/register`) {
    clientNumber += 1;
    return answer(201, {
      client_id: lastClient(),
      token_endpoint_auth_method: "none",
    });
  }
  if (url === `${ISSUER}/token`) {
    const sent = new URLSearchParams(request?.body).get("client_id");
    if (sent === droppedClient) {
      return answer(401, { error: "invalid_client" });
    }
    tokenNumber += 1;
    return answer(200, {
      access_token: `access-${tokenNumber}`,
      refresh_token: `refresh-${tokenNumber}`,
      token_type: "Bearer",
      expires_in: 3600,
    });
  }
  return answer(404, "");
};

const askedOf = (url: string) => asked.filter((a) => a.url === url);

// ── Calls ──────────────────────────────────────────────────────────────
const post = async (body: unknown, vault = VAULT) => {
  const res = await app.request(`/v2/vaults/${vault}/mcp-servers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as unknown };
};

const messageOf = (json: unknown): string =>
  (json as { error: { message: string } }).error.message;

/** Start a sign-in. The answer is what a browser would hold after it. */
const authorize = async (query: string) => {
  const res = await app.request(`/v1/apps/remote-mcp/authorize?${query}`, {
    headers: { "x-workspace-id": VAULT },
  });
  const location = new URL(res.headers.get("location") ?? "");
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return {
    status: res.status,
    location,
    cookie,
    state: location.searchParams.get("state") ?? "",
  };
};

const callback = async (query: Record<string, string>, cookie?: string) => {
  const res = await app.request(
    `/v1/apps/remote-mcp/callback?${new URLSearchParams(query)}`,
    { headers: cookie ? { cookie } : {} },
  );
  const location = new URL(res.headers.get("location") ?? "");
  return { status: res.status, location, params: location.searchParams };
};

const connections = () =>
  db.appConnection.findMany({
    where: { workspaceId: VAULT, deletedAt: null },
    orderBy: { connectedAt: "asc" },
  });

const cleanup = async () => {
  const vaults = { in: [VAULT, OTHER_VAULT] };
  const orgs = { in: [ORG, OTHER_ORG] };
  const scoped = { OR: [{ workspaceId: vaults }, { organizationId: orgs }] };
  await db.policyRuleV2.deleteMany({ where: scoped });
  await db.auditLog.deleteMany({ where: { userId: OWNER } });
  await db.appConnection.deleteMany({ where: scoped });
  await db.mcpServer.deleteMany({ where: { workspaceId: vaults } });
  await db.organizationMember.deleteMany({ where: { organizationId: orgs } });
  await db.workspace.deleteMany({ where: { id: vaults } });
  await db.organization.deleteMany({ where: { id: orgs } });
  await db.user.deleteMany({ where: { id: OWNER } });
};

const membership = {
  organizationId: ORG,
  userId: OWNER,
  userEmail: `${OWNER}@example.com`,
  role: "owner",
} as const;

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  process.env.GATEWAY_INTERNAL_URL = GATEWAY;
  process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
  vi.stubGlobal("fetch", fetchMock);
  ({ db } = await import("@onecli/db"));
  const providers = await import("../providers");
  providers.initSelfUrl(SELF_URL);
  const { mcpHttp } = await import("../services/mcp-server-service");
  mcpHttp.request = server;
  const { scopedOwner } = await import("../lib/ciphertext-owners");
  openCredentials = async (id) => {
    const row = await db.appConnection.findUniqueOrThrow({ where: { id } });
    return JSON.parse(
      await providers
        .getCrypto()
        .decrypt(
          String(row.credentials),
          await scopedOwner("appConnection", { workspaceId: VAULT }, id),
        ),
    ) as Record<string, unknown>;
  };
  const { createApiApp } = await import("../app");
  const resourceHooks: ResourceHooks = {
    beforeStartAgentSession: async () => {},
    beforeCreateSecret: async () => {},
    beforeCreateWorkspace: async () => {},
    workspaceLimit: async () => ({
      current: 0,
      limit: Infinity,
      plan: "enterprise",
    }),
  };
  const { initSessionEnforcer } =
    await import("../providers/session-enforcer.js");
  initSessionEnforcer(async () => null);
  const memberOf = async (userId: string, organizationId: string) =>
    (await db.organizationMember.count({
      where: { userId, organizationId, status: { not: "suspended" } },
    })) > 0;
  app = createApiApp(
    { getSession: async () => ({ id: OWNER, email: `${OWNER}@example.com` }) },
    {
      selfUrl: SELF_URL,
      hooks: {
        accessCheck: {
          roleOf: async (userId, organizationId) =>
            (await memberOf(userId, organizationId)) ? "owner" : null,
          canUseVault: (userId, vault) =>
            memberOf(userId, vault.organizationId),
          anotherOwnerOf: async () => null,
          seesOrgRules: async () => false,
        },
        connectionHooks: { beforeCreate: async () => {} },
        resourceHooks,
      },
    },
  );

  await cleanup();
  await db.organization.create({ data: { id: ORG, name: ORG, slug: ORG } });
  await db.workspace.create({
    data: { id: VAULT, name: VAULT, organizationId: ORG },
  });
  await db.user.create({
    data: { id: OWNER, email: `${OWNER}@example.com`, externalAuthId: OWNER },
  });
  await db.organizationMember.create({ data: membership });

  // Another organization, with a server and a service of its own. The
  // person is no member of it.
  await db.organization.create({
    data: { id: OTHER_ORG, name: OTHER_ORG, slug: OTHER_ORG },
  });
  await db.workspace.create({
    data: { id: OTHER_VAULT, name: OTHER_VAULT, organizationId: OTHER_ORG },
  });
  await db.mcpServer.create({
    data: {
      id: OTHER_SERVER,
      workspaceId: OTHER_VAULT,
      url: SERVER,
      resource: SERVER,
      issuer: ISSUER,
      authorizationEndpoint: `${ISSUER}/authorize`,
      tokenEndpoint: `${ISSUER}/token`,
      clientId: "their-client",
      redirectUri: CALLBACK,
      scopes: ["read"],
    },
  });
  await db.appConnection.create({
    data: {
      id: OTHER_CONNECTION,
      workspaceId: OTHER_VAULT,
      provider: "remote-mcp",
      credentials: "sealed-for-them",
      metadata: { mcp_server_url: SERVER, issuer: ISSUER },
    },
  });
});

afterAll(async () => {
  if (!PROOF_URL) return;
  await cleanup();
  vi.unstubAllGlobals();
});

describe.skipIf(!PROOF_URL)("a remote MCP server, from its URL", () => {
  let serverId = "";
  let firstConnection = "";

  it("refuses a URL it must not connect, and asks nothing of it", async () => {
    for (const url of [
      "http://mcp.remotemcp.example/mcp",
      "https://127.0.0.1/mcp",
      "https://mcp.remotemcp.example:8443/mcp",
      "https://localhost/mcp",
    ]) {
      expect((await post({ url })).status).toBe(400);
    }
    const builtIn = await post({ url: "https://api.github.com/mcp" });
    expect(builtIn.status).toBe(409);
    expect(messageOf(builtIn.json)).toContain("GitHub");
    // A body that is not the one asked for is `/v2`'s own refusal.
    expect((await post({})).status).toBe(422);
    expect(asked).toEqual([]);
    expect(await db.mcpServer.count({ where: { workspaceId: VAULT } })).toBe(0);
  });

  it("discovers the sign-in and registers a client", async () => {
    const made = await post({ url: `${SERVER}/` });
    expect(made.status).toBe(200);
    expect(made.json).toEqual({
      id: expect.any(String) as string,
      url: SERVER,
    });
    serverId = (made.json as { id: string }).id;

    const row = await db.mcpServer.findUniqueOrThrow({
      where: { id: serverId },
    });
    expect(row).toMatchObject({
      workspaceId: VAULT,
      url: SERVER,
      resource: SERVER,
      issuer: ISSUER,
      tokenEndpoint: `${ISSUER}/token`,
      clientId: "proof-client-1",
      redirectUri: CALLBACK,
      scopes: ["read"],
    });
    const registration = askedOf(`${ISSUER}/register`);
    expect(registration).toHaveLength(1);
    expect(JSON.parse(registration[0]?.request?.body ?? "{}")).toMatchObject({
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    });

    const audit = await db.auditLog.findFirstOrThrow({
      where: { userId: OWNER },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).toMatchObject({
      action: "create",
      resource: "app-config",
      workspaceId: VAULT,
      // Ids and names only: no address.
      metadata: { provider: "remote-mcp", mcpServerId: serverId },
    });

    // The same server again is the same row, with a client registered anew:
    // the way out when the server dropped the one stored.
    const again = await post({ url: SERVER });
    expect((again.json as { id: string }).id).toBe(serverId);
    expect(askedOf(`${ISSUER}/register`)).toHaveLength(2);
    const updated = await db.mcpServer.findUniqueOrThrow({
      where: { id: serverId },
    });
    expect(updated.clientId).toBe("proof-client-2");
    const audits = await db.auditLog.findMany({
      where: { userId: OWNER, resource: "app-config" },
      orderBy: { createdAt: "asc" },
    });
    expect(audits.map((row) => row.action)).toEqual(["create", "update"]);
    expect(JSON.stringify(audits.map((row) => row.metadata))).not.toContain(
      "remotemcp.example",
    );
  });

  it("sends the browser to the sign-in with PKCE and the resource", async () => {
    const started = await authorize(`server=${serverId}`);
    expect(started.status).toBe(302);
    expect(started.location.origin + started.location.pathname).toBe(
      `${ISSUER}/authorize`,
    );
    const q = started.location.searchParams;
    expect(Object.fromEntries(q)).toMatchObject({
      response_type: "code",
      client_id: lastClient(),
      redirect_uri: CALLBACK,
      code_challenge_method: "S256",
      resource: SERVER,
      scope: "read",
    });
    expect(q.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(started.cookie).toBe(`oauth_state=${started.state}`);

    // No server starts nothing. Nor does a name that is not one plain line.
    // The page it lands on is still this vault's.
    for (const query of ["server=nope", `server=${serverId}&name=a%0Ab`]) {
      const none = await authorize(query);
      expect(none.location.pathname).toBe("/app-connect/remote-mcp");
      expect(none.location.searchParams.get("status")).toBe("error");
      expect(none.location.searchParams.get("vaultId")).toBe(VAULT);
    }
  });

  it("refuses another organization's server, service and vault", async () => {
    const before = asked.length;
    // The rows are real, so a refusal here is the fence and not a missing id.
    expect(await db.mcpServer.count({ where: { id: OTHER_SERVER } })).toBe(1);
    expect(
      await db.appConnection.count({ where: { id: OTHER_CONNECTION } }),
    ).toBe(1);
    for (const query of [
      `server=${OTHER_SERVER}`,
      `connectionId=${OTHER_CONNECTION}`,
    ]) {
      const none = await authorize(query);
      expect(none.location.pathname, query).toBe("/app-connect/remote-mcp");
      expect(none.location.searchParams.get("status"), query).toBe("error");
      expect(none.cookie, query).toBe("");
    }
    // Their vault is not one to prepare a server in.
    expect((await post({ url: SERVER }, OTHER_VAULT)).status).toBe(404);
    expect(asked.length).toBe(before);
    const theirs = await db.mcpServer.findUniqueOrThrow({
      where: { id: OTHER_SERVER },
    });
    expect(theirs.clientId).toBe("their-client");
  });

  it("finishes nothing for a callback it cannot trust", async () => {
    const started = await authorize(`server=${serverId}`);
    const good = { state: started.state, code: "c0de" };

    // Another browser: the state is real, the cookie is not there.
    expect((await callback(good)).params.get("status")).toBe("error");
    // A state changed after signing.
    const forged = Buffer.from(
      JSON.stringify({
        ...(JSON.parse(
          Buffer.from(started.state, "base64url").toString(),
        ) as object),
      }).replace(VAULT, `${VAULT}x`),
    ).toString("base64url");
    expect(
      (
        await callback({ ...good, state: forged }, `oauth_state=${forged}`)
      ).params.get("status"),
    ).toBe("error");
    // An answer that names another issuer.
    const other = await callback(
      { ...good, iss: "https://evil.example" },
      started.cookie,
    );
    expect(other.params.get("message")).toContain("another server");
    // An answer with no issuer, from a server that said it names one.
    const strict = await authorize(`server=${serverId}`);
    await db.mcpServer.update({
      where: { id: serverId },
      data: { returnsIssuer: true },
    });
    const unnamed = await callback(
      { state: strict.state, code: "c0de" },
      strict.cookie,
    );
    expect(unnamed.params.get("message")).toContain("another server");
    await db.mcpServer.update({
      where: { id: serverId },
      data: { returnsIssuer: false },
    });
    // A cancelled sign-in says so.
    const again = await authorize(`server=${serverId}`);
    const cancelled = await callback(
      { state: again.state, error: "access_denied" },
      again.cookie,
    );
    expect(cancelled.params.get("message")).toContain("cancelled");
    // A retry is for the same vault.
    expect(cancelled.params.get("vaultId")).toBe(VAULT);

    expect(askedOf(`${ISSUER}/token`)).toEqual([]);
    expect(await connections()).toEqual([]);
  });

  it("stores nothing for a person who lost the vault since", async () => {
    const started = await authorize(`server=${serverId}`);
    await db.organizationMember.deleteMany({
      where: { organizationId: ORG, userId: OWNER },
    });
    try {
      const done = await callback(
        { state: started.state, code: "c0de", iss: ISSUER },
        started.cookie,
      );
      expect(done.params.get("status")).toBe("error");
      expect(done.params.get("message")).toContain("no longer use this vault");
    } finally {
      await db.organizationMember.create({ data: membership });
    }
    // The code was not spent, and nothing was stored.
    expect(askedOf(`${ISSUER}/token`)).toEqual([]);
    expect(await connections()).toEqual([]);
  });

  it("stores the token as a service the gateway can use alone", async () => {
    const started = await authorize(`server=${serverId}&name=Proof%20Server`);
    const done = await callback(
      { state: started.state, code: "c0de", iss: ISSUER },
      started.cookie,
    );
    expect(done.status).toBe(302);
    expect(done.location.pathname).toBe("/app-connect/remote-mcp");
    expect(done.params.get("status")).toBe("success");
    firstConnection = done.params.get("connected") ?? "";
    expect(done.params.get("vaultId")).toBe(VAULT);

    // The exchange proves the code with the verifier of the challenge sent.
    const exchange = new URLSearchParams(
      askedOf(`${ISSUER}/token`)[0]?.request?.body,
    );
    expect(
      createHash("sha256")
        .update(exchange.get("code_verifier") ?? "")
        .digest("base64url"),
    ).toBe(started.location.searchParams.get("code_challenge"));
    expect(Object.fromEntries(exchange)).toMatchObject({
      grant_type: "authorization_code",
      code: "c0de",
      redirect_uri: CALLBACK,
      client_id: "proof-client-2",
      resource: SERVER,
    });
    expect(exchange.has("client_secret")).toBe(false);

    const [row] = await connections();
    expect(row).toMatchObject({
      id: firstConnection,
      provider: "remote-mcp",
      status: "connected",
      label: "Proof Server",
      metadata: { mcp_server_url: SERVER, issuer: ISSUER },
    });
    expect(String(row?.credentials)).not.toContain("access-1");
    const credentials = await openCredentials(firstConnection);
    expect(credentials).toEqual({
      access_token: "access-1",
      refresh_token: "refresh-1",
      expires_at: expect.any(Number) as number,
      mcp_server_url: SERVER,
      resource: SERVER,
      token_endpoint: `${ISSUER}/token`,
      client_id: "proof-client-2",
    });

    const audit = await db.auditLog.findFirstOrThrow({
      where: { userId: OWNER, resource: "app-connection" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).toMatchObject({
      action: "create",
      workspaceId: VAULT,
      metadata: {
        connectionId: firstConnection,
        provider: "remote-mcp",
        mcpServerId: serverId,
      },
    });
    expect(JSON.stringify(audit.metadata)).not.toContain("access-1");
    expect(JSON.stringify(audit.metadata)).not.toContain("remotemcp.example");

    // The same link a second time: its cookie is gone, so it adds nothing.
    await callback({ state: started.state, code: "c0de" });
    expect(await connections()).toHaveLength(1);
  });

  it("makes a second sign-in a second service, named after the host", async () => {
    const started = await authorize(`server=${serverId}`);
    const done = await callback(
      { state: started.state, code: "c0de2" },
      started.cookie,
    );
    expect(done.params.get("status")).toBe("success");
    const rows = await connections();
    expect(rows.map((row) => row.label)).toEqual([
      "Proof Server",
      "mcp.remotemcp.example",
    ]);
    expect(rows[1]?.id).toBe(done.params.get("connected"));
  });

  it("connects a service again without adding one", async () => {
    const started = await authorize(`connectionId=${firstConnection}`);
    expect(started.location.origin).toBe(ISSUER);
    const done = await callback(
      { state: started.state, code: "c0de3" },
      started.cookie,
    );
    expect(done.params.get("status")).toBe("success");
    // A reconnect adds no service, so it names none.
    expect(done.params.has("connected")).toBe(false);
    expect(await connections()).toHaveLength(2);
    expect(await openCredentials(firstConnection)).toMatchObject({
      access_token: "access-3",
      refresh_token: "refresh-3",
      mcp_server_url: SERVER,
    });
    // Connecting again used the stored client and registered nothing.
    expect(askedOf(`${ISSUER}/register`)).toHaveLength(2);

    // A connection of another app is not one to sign in to here.
    const other = await authorize("connectionId=not-a-connection");
    expect(other.location.searchParams.get("status")).toBe("error");
  });

  it("finishes a sign-in with the client it started with", async () => {
    // Two set-ups of one URL at once: the second registers its own client
    // and the row now names it. The first sign-in still ends as itself.
    const started = await authorize(`server=${serverId}`);
    const mine = started.location.searchParams.get("client_id") ?? "";
    await post({ url: SERVER });
    expect(lastClient()).not.toBe(mine);
    const done = await callback(
      { state: started.state, code: "c0de4" },
      started.cookie,
    );
    expect(done.params.get("status")).toBe("success");
    const exchange = new URLSearchParams(
      askedOf(`${ISSUER}/token`).at(-1)?.request?.body,
    );
    expect(exchange.get("client_id")).toBe(mine);
    // The gateway renews as the client the token was given to.
    expect(
      await openCredentials(done.params.get("connected") ?? ""),
    ).toMatchObject({ client_id: mine });
  });

  it("forgets a client the server refuses, and registers anew", async () => {
    const registered = () => askedOf(`${ISSUER}/register`).length;
    // At the token endpoint.
    const started = await authorize(`connectionId=${firstConnection}`);
    droppedClient = started.location.searchParams.get("client_id");
    const refused = await callback(
      { state: started.state, code: "c0de5" },
      started.cookie,
    );
    droppedClient = null;
    expect(refused.params.get("status")).toBe("error");
    expect(refused.params.get("message")).toContain("no longer knows OneCLI");
    // The retry is for the same service, in the same vault.
    expect(refused.params.get("connectionId")).toBe(firstConnection);
    expect(refused.params.get("vaultId")).toBe(VAULT);
    expect(await db.mcpServer.count({ where: { workspaceId: VAULT } })).toBe(0);
    const forgotten = await db.auditLog.findFirstOrThrow({
      where: { userId: OWNER, resource: "app-config" },
      orderBy: { createdAt: "desc" },
    });
    expect(forgotten.action).toBe("delete");
    // The token it had is untouched.
    expect(await openCredentials(firstConnection)).toMatchObject({
      access_token: "access-3",
    });

    // Connecting again registers a new client and works.
    const before = registered();
    const again = await authorize(`connectionId=${firstConnection}`);
    expect(registered()).toBe(before + 1);
    expect(again.location.searchParams.get("client_id")).toBe(lastClient());
    // On the sign-in page itself, when the server sends the browser back.
    const sentBack = await callback(
      { state: again.state, error: "invalid_client" },
      again.cookie,
    );
    expect(sentBack.params.get("message")).toContain("no longer knows OneCLI");
    expect(await db.mcpServer.count({ where: { workspaceId: VAULT } })).toBe(0);

    const third = await authorize(`connectionId=${firstConnection}`);
    expect(registered()).toBe(before + 2);
    const done = await callback(
      { state: third.state, code: "c0de6" },
      third.cookie,
    );
    expect(done.params.get("status")).toBe("success");
    expect(await openCredentials(firstConnection)).toMatchObject({
      client_id: lastClient(),
    });
    expect(await connections()).toHaveLength(3);
  });
});

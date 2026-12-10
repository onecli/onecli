// No edition pin: it runs in both CI lanes. A stand-in access check (every
// member has full standing in their organization) keeps one law in both.
// Who may change these settings in a build with teams is in the private
// suite.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * `/v2/org/apps/{provider}` in the public build, on REAL PostgreSQL. What
 * must hold in every build: a caller reads and changes the settings of
 * their own organization and of no other, the secret is stored sealed and
 * never answered or logged, a change is audited and tells the gateway, and
 * the accounts made with the old settings are disconnected.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2oap-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const OWNER = `${P}owner`;
const OTHER = `${P}other`;
const USERS = [OWNER, OTHER];
const V1 = `${P}v1`;
const OV = `${P}ov`;
const VAULTS = [V1, OV];
const APP = "gitlab";
/** Built at run time so the file holds no key-shaped literal. */
const made = (tag: string) => [P, tag, "0123456789abcdef"].join("-");
const FIRST = made("first-client-value");
const SECOND = made("second-client-value");
const THEIRS = made("their-client-value");
// The gateway's door for the api: an address and a secret of 32 characters
// or more. The flush is recorded, not sent.
const GATEWAY = "http://gateway.v2oap.test";
const DOOR_SECRET = made("gateway-door-value");

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

interface OrgApp {
  provider: string;
  configured: boolean;
  enabled: boolean;
  settings: Record<string, string>;
  hasClientSecret: boolean;
  dependents: { orgConnections: number; vaultConnections: number };
}

interface OrgAppSummary {
  provider: string;
  name: string;
  group: { id: string; name: string } | null;
  fields: {
    name: string;
    isSecret: boolean;
    options: { id: string; label: string }[] | null;
    defaultValue: string | null;
  }[];
  configured: boolean;
  enabled: boolean;
  hasClientSecret: boolean;
  serverApp: boolean;
}

const session = (user: string, org: string) => ({
  authorization: `Bearer s-${user}`,
  "x-organization-id": org,
});

const call = (
  method: "GET" | "PUT" | "DELETE",
  provider: string,
  body?: unknown,
  headers: Record<string, string> = session(OWNER, ORG),
) =>
  app.request(`/v2/org/apps/${provider}`, {
    method,
    headers:
      body === undefined
        ? headers
        : { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const read = async (
  provider = APP,
  headers: Record<string, string> = session(OWNER, ORG),
): Promise<OrgApp> => {
  const res = await call("GET", provider, undefined, headers);
  expect({ provider, status: res.status }).toEqual({ provider, status: 200 });
  return (await res.json()) as OrgApp;
};

/** The list, as text (to search for a value) and by app. */
const list = async (headers: Record<string, string> = session(OWNER, ORG)) => {
  const res = await app.request("/v2/org/apps", { headers });
  expect(res.status).toBe(200);
  const text = await res.text();
  const body = JSON.parse(text) as {
    data: OrgAppSummary[];
    nextCursor: string | null;
  };
  const of = (provider: string) =>
    body.data.find((row) => row.provider === provider);
  return { text, body, of };
};

const put = (
  fields: Record<string, unknown>,
  headers: Record<string, string> = session(OWNER, ORG),
  provider = APP,
) => call("PUT", provider, { fields }, headers);

/** The gateway calls a change made, by what each asked to flush. */
let flushed: unknown[] = [];

/** The stored secret of an organization's settings, opened. */
const storedSecret = async (organizationId: string) => {
  const { getCrypto } = await import("../../providers/crypto.js");
  const { scopedOwner } = await import("../ciphertext-owners.js");
  const row = await db.appConfig.findUnique({
    where: { organizationId_provider: { organizationId, provider: APP } },
    select: { id: true, credentials: true },
  });
  if (!row?.credentials) return null;
  const opened: unknown = JSON.parse(
    await getCrypto().decrypt(
      row.credentials,
      await scopedOwner("appConfig", { organizationId }, row.id),
    ),
  );
  return { id: row.id, sealed: row.credentials, opened };
};

const auditRows = (organizationId: string) =>
  db.auditLog.findMany({
    where: { organizationId, resource: "app-config" },
    select: { action: true, userId: true, source: true, metadata: true },
    orderBy: { createdAt: "asc" },
  });

describe.skipIf(!PROOF_URL)("/v2/org/apps/{provider} (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    // Test values, in parts so the file holds no key-shaped literal.
    process.env.OAUTH_STATE_SECRET = [
      "pg-proof-cursor-secret",
      "0123456789",
    ].join("-");
    process.env.CREDENTIAL_PEPPER_SECRET ??= [
      "pg-proof-credential-pepper",
      "0123456789ab",
    ].join("-");
    process.env.GATEWAY_INTERNAL_URL = GATEWAY;
    process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
    ({ db } = await import("@onecli/db"));
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
    const memberOf = async (userId: string, organizationId: string) =>
      (await db.organizationMember.count({
        where: { userId, organizationId, status: { not: "suspended" } },
      })) > 0;
    app = createApiApp(
      {
        getSession: async (request) => {
          const user = (request.headers.get("authorization") ?? "").replace(
            "Bearer s-",
            "",
          );
          return USERS.includes(user)
            ? { id: `${user}-auth`, email: `${user}@example.com` }
            : null;
        },
      },
      {
        hooks: {
          accessCheck: {
            roleOf: async (userId, organizationId) =>
              (await memberOf(userId, organizationId)) ? "owner" : null,
            canUseVault: (userId, vault) =>
              memberOf(userId, vault.organizationId),
            anotherOwnerOf: async () => null,
            seesOrgRules: async () => false,
          },
          appFilter: { getAvailableProviders: async () => null },
        },
      },
    );
  }, 120_000);

  const clean = async () => {
    const organizationId = { in: [ORG, OTHER_ORG] };
    await db.auditLog.deleteMany({
      where: { OR: [{ organizationId }, { userId: { in: USERS } }] },
    });
    await db.appConnection.deleteMany({
      where: { OR: [{ organizationId }, { workspaceId: { in: VAULTS } }] },
    });
    await db.appConfig.deleteMany({
      where: { OR: [{ organizationId }, { workspaceId: { in: VAULTS } }] },
    });
    await db.managingKey.deleteMany({ where: { userId: { in: USERS } } });
    await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
    await db.organizationMember.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { id: { in: USERS } } });
    await db.organization.deleteMany({ where: { id: organizationId } });
  };

  beforeEach(async () => {
    await clean();
    flushed = [];
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    for (const org of [ORG, OTHER_ORG]) {
      await db.organization.create({
        data: { id: org, name: org, slug: `${org}-slug` },
      });
    }
    for (const [user, org, vault] of [
      [OWNER, ORG, V1],
      [OTHER, OTHER_ORG, OV],
    ] as const) {
      await db.user.create({
        data: {
          id: user,
          email: `${user}@example.com`,
          externalAuthId: `${user}-auth`,
        },
      });
      await db.organizationMember.create({
        data: {
          organizationId: org,
          userId: user,
          userEmail: `${user}@example.com`,
          role: "owner",
        },
      });
      await db.workspace.create({
        data: {
          id: vault,
          name: vault,
          organizationId: org,
          accessProfile: vaultAccessProfileCreate(org),
        },
      });
    }
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === `${GATEWAY}/internal/cache/invalidate`) {
        flushed.push(JSON.parse(String(init?.body)));
      }
      return new Response("{}");
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (db) await clean();
    await db?.$disconnect();
  });

  it("nothing saved reads as not configured, with no settings", async () => {
    expect(await read()).toEqual({
      provider: APP,
      configured: false,
      enabled: false,
      settings: {},
      hasClientSecret: false,
      dependents: { orgConnections: 0, vaultConnections: 0 },
    });
  });

  it("saves the settings sealed, and never answers the secret", async () => {
    const res = await put({ clientId: "our-client", clientSecret: FIRST });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(FIRST);
    expect(JSON.parse(text)).toEqual({
      provider: APP,
      configured: true,
      enabled: true,
      settings: { clientId: "our-client" },
      hasClientSecret: true,
      dependents: { orgConnections: 0, vaultConnections: 0 },
    });
    // The read after it holds the same, and no secret.
    const again = await call("GET", APP);
    const againText = await again.text();
    expect(againText).not.toContain(FIRST);
    expect(JSON.parse(againText)).toEqual(JSON.parse(text));
    // Stored sealed: the column does not hold the text, and opens to it.
    const stored = await storedSecret(ORG);
    expect(stored?.sealed).not.toContain(FIRST);
    expect(stored?.opened).toEqual({ clientSecret: FIRST });
  });

  it("a secret left out or empty keeps the stored one", async () => {
    await put({ clientId: "our-client", clientSecret: FIRST });
    for (const fields of [
      { clientId: "renamed-client" },
      { clientId: "renamed-client", clientSecret: "" },
    ]) {
      const res = await put(fields);
      expect(res.status).toBe(200);
      expect(((await res.json()) as OrgApp).settings).toEqual({
        clientId: "renamed-client",
      });
      expect((await storedSecret(ORG))?.opened).toEqual({
        clientSecret: FIRST,
      });
    }
    // A new secret replaces it.
    await put({ clientId: "renamed-client", clientSecret: SECOND });
    expect((await storedSecret(ORG))?.opened).toEqual({
      clientSecret: SECOND,
    });
  });

  it("a stored setting under a secret field's name is not answered", async () => {
    // A row written some other way, with the secret among the plain
    // settings and a setting the app does not declare.
    await db.appConfig.create({
      data: {
        provider: APP,
        scope: "organization",
        organizationId: ORG,
        enabled: true,
        settings: {
          clientId: "our-client",
          clientSecret: FIRST,
          notDeclared: SECOND,
          asNumber: 7,
        },
      },
    });
    const res = await call("GET", APP);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(FIRST);
    expect(text).not.toContain(SECOND);
    const body = JSON.parse(text) as OrgApp;
    expect(body.settings).toEqual({ clientId: "our-client" });
    // No sealed secret is stored, and the answer says so.
    expect(body.hasClientSecret).toBe(false);
  });

  it("each organization reads and changes its own settings only", async () => {
    const theirs = session(OTHER, OTHER_ORG);
    await put({ clientId: "our-client", clientSecret: FIRST });
    await put({ clientId: "their-client", clientSecret: THEIRS }, theirs);
    expect((await read()).settings).toEqual({ clientId: "our-client" });
    expect((await read(APP, theirs)).settings).toEqual({
      clientId: "their-client",
    });
    // A member of one organization cannot name the other.
    for (const [user, org] of [
      [OWNER, OTHER_ORG],
      [OTHER, ORG],
    ] as const) {
      for (const method of ["GET", "PUT", "DELETE"] as const) {
        const res = await call(
          method,
          APP,
          method === "PUT" ? { fields: { clientId: "taken" } } : undefined,
          session(user, org),
        );
        expect({ user, method, status: res.status }).toEqual({
          user,
          method,
          status: 401,
        });
        const text = await res.text();
        expect(text).not.toContain("their-client");
        expect(text).not.toContain("our-client");
      }
    }
    // Removing ours leaves theirs, sealed as it was.
    const before = await storedSecret(OTHER_ORG);
    expect((await call("DELETE", APP)).status).toBe(204);
    expect((await read()).configured).toBe(false);
    expect(await storedSecret(OTHER_ORG)).toEqual(before);
    expect(before?.opened).toEqual({ clientSecret: THEIRS });
    // And removing what we do not have is 404, theirs untouched.
    expect((await call("DELETE", APP)).status).toBe(404);
    expect((await read(APP, theirs)).configured).toBe(true);
  });

  it("a change is audited without the secret, and tells the gateway", async () => {
    const saved = await put({ clientId: "our-client", clientSecret: FIRST });
    expect(saved.status).toBe(200);
    const id = (await storedSecret(ORG))?.id;
    // One gateway call, naming this organization only.
    expect(flushed).toEqual([{ organizationId: ORG }]);
    flushed = [];
    expect((await call("DELETE", APP)).status).toBe(204);
    expect(flushed).toEqual([{ organizationId: ORG }]);
    const rows = await auditRows(ORG);
    expect(rows).toEqual([
      {
        action: "update",
        userId: OWNER,
        source: "api",
        metadata: {
          provider: APP,
          scope: "organization",
          appConfigId: id,
          fields: ["clientId", "clientSecret"],
          closedRequests: 0,
        },
      },
      {
        action: "delete",
        userId: OWNER,
        source: "api",
        metadata: { provider: APP, scope: "organization", closedRequests: 0 },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(FIRST);
    expect(await auditRows(OTHER_ORG)).toEqual([]);
    // A read is not audited and makes no gateway call.
    flushed = [];
    await read();
    expect(flushed).toEqual([]);
    expect(await auditRows(ORG)).toHaveLength(2);
  });

  it("a save or a removal disconnects the accounts made with the old settings", async () => {
    await put({ clientId: "our-client", clientSecret: FIRST });
    const id = (await storedSecret(ORG))?.id;
    const theirs = session(OTHER, OTHER_ORG);
    await put({ clientId: "their-client", clientSecret: THEIRS }, theirs);
    const theirId = (await storedSecret(OTHER_ORG))?.id;
    const seed = async () => {
      await db.appConnection.createMany({
        data: [
          {
            id: `${P}conn-org`,
            provider: APP,
            scope: "organization",
            organizationId: ORG,
            appConfigId: id,
          },
          {
            id: `${P}conn-vault`,
            provider: APP,
            scope: "workspace",
            workspaceId: V1,
            appConfigId: id,
          },
        ],
        skipDuplicates: true,
      });
    };
    await db.appConnection.create({
      data: {
        id: `${P}conn-theirs`,
        provider: APP,
        scope: "organization",
        organizationId: OTHER_ORG,
        appConfigId: theirId,
      },
    });
    const left = async () =>
      (
        await db.appConnection.findMany({
          where: { id: { startsWith: `${P}conn-` } },
          select: { id: true },
          orderBy: { id: "asc" },
        })
      ).map((row) => row.id);

    await seed();
    expect((await read()).dependents).toEqual({
      orgConnections: 1,
      vaultConnections: 1,
    });
    await put({ clientId: "our-client", clientSecret: SECOND });
    expect(await left()).toEqual([`${P}conn-theirs`]);
    await seed();
    expect((await call("DELETE", APP)).status).toBe(204);
    expect(await left()).toEqual([`${P}conn-theirs`]);
    // The other organization's count was never ours to read.
    expect((await read(APP, theirs)).dependents.orgConnections).toBe(1);
  });

  it("lists every app that takes settings, and none of what was saved", async () => {
    const { getApps } = await import("../../apps/registry.js");
    const taking = getApps().filter((a) => a.configurable);
    await put({ clientId: "our-client", clientSecret: FIRST });
    const { text, body, of } = await list();
    expect(body.nextCursor).toBeNull();
    expect(body.data.map((row) => row.provider).sort()).toEqual(
      taking.map((a) => a.id).sort(),
    );
    expect(body.data.map((row) => row.name)).toEqual(
      [...body.data.map((row) => row.name)].sort((a, b) =>
        a.localeCompare(b, "en"),
      ),
    );
    // An app that takes no settings of its own is not in the list.
    const without = getApps().find((a) => !a.configurable);
    expect(without).toBeDefined();
    expect(of(without?.id ?? "")).toBeUndefined();
    // Exactly these fields: a new one must be looked at here first.
    for (const row of body.data) {
      expect(Object.keys(row).sort()).toEqual([
        "configured",
        "darkIcon",
        "enabled",
        "fields",
        "group",
        "hasClientSecret",
        "hint",
        "icon",
        "name",
        "provider",
        "serverApp",
      ]);
      for (const field of row.fields) {
        expect(Object.keys(field).sort()).toEqual([
          "defaultValue",
          "description",
          "isSecret",
          "label",
          "name",
          "options",
          "placeholder",
        ]);
        // A choice is an id and what to show for it, from the app's own
        // definition.
        for (const option of field.options ?? []) {
          expect(Object.keys(option).sort()).toEqual([
            "id",
            "label",
            "warning",
          ]);
        }
      }
    }
    // The one field with fixed choices today, as the app declares it.
    expect(
      of("salesforce")?.fields.find((f) => f.name === "environment"),
    ).toMatchObject({
      isSecret: false,
      options: [
        { id: "production", label: "Production" },
        { id: "sandbox", label: "Sandbox" },
      ],
      defaultValue: "production",
    });
    expect(of(APP)).toMatchObject({
      configured: true,
      enabled: true,
      hasClientSecret: true,
      group: null,
      fields: [
        { name: "clientId", isSecret: false },
        { name: "clientSecret", isSecret: true },
      ],
    });
    expect(of("github")).toMatchObject({
      configured: false,
      enabled: false,
      hasClientSecret: false,
    });
    // Not the secret, and not the client id either.
    expect(text).not.toContain(FIRST);
    expect(text).not.toContain("our-client");
    const stored = await storedSecret(ORG);
    expect(stored?.opened).toEqual({ clientSecret: FIRST });
    expect(text).not.toContain(stored?.sealed ?? "no sealed text");
    // A row turned off still reads as saved.
    await db.appConfig.updateMany({
      where: { organizationId: ORG, provider: APP },
      data: { enabled: false },
    });
    expect((await list()).of(APP)).toMatchObject({
      configured: true,
      enabled: false,
      hasClientSecret: true,
    });
  });

  it("the read behind the list hands on two yes or no facts, and no stored text", async () => {
    const { listOrgAppConfigStates } =
      await import("../../services/app-config-service.js");
    await put({ clientId: "our-client", clientSecret: FIRST });
    await put(
      { clientId: "their-client", clientSecret: THEIRS },
      session(OTHER, OTHER_ORG),
      "github",
    );
    const states = await listOrgAppConfigStates(ORG, [APP, "github"]);
    // Theirs is not ours: github is the other organization's row.
    expect([...states.keys()]).toEqual([APP]);
    const state = states.get(APP);
    expect(state).toEqual({ enabled: true, hasCredentials: true });
    expect(Object.keys(state ?? {}).sort()).toEqual([
      "enabled",
      "hasCredentials",
    ]);
    const stored = await storedSecret(ORG);
    expect(stored?.sealed).toBeTruthy();
    const text = JSON.stringify([...states.entries()]);
    expect(text).not.toContain(stored?.sealed ?? "no sealed text");
    expect(text).not.toContain("our-client");
  });

  it("the list is each organization's own", async () => {
    const theirs = session(OTHER, OTHER_ORG);
    await put({ clientId: "our-client", clientSecret: FIRST });
    await put(
      { clientId: "their-client", clientSecret: THEIRS },
      theirs,
      "github",
    );
    const ours = await list();
    expect(ours.of(APP)?.configured).toBe(true);
    expect(ours.of("github")?.configured).toBe(false);
    const other = await list(theirs);
    expect(other.of(APP)?.configured).toBe(false);
    expect(other.of("github")?.configured).toBe(true);
    // A vault's own settings for an app are not the organization's, even
    // on a row that names the organization as well.
    await db.appConfig.create({
      data: {
        scope: "workspace",
        workspaceId: V1,
        organizationId: ORG,
        provider: "bitbucket",
        enabled: true,
        settings: { clientId: "vault-client" },
      },
    });
    expect((await list()).of("bitbucket")?.configured).toBe(false);
    // A member of one organization cannot name the other.
    for (const { user, org } of [
      { user: OWNER, org: OTHER_ORG },
      { user: OTHER, org: ORG },
    ]) {
      const res = await app.request("/v2/org/apps", {
        headers: session(user, org),
      });
      expect({ user, status: res.status }).toEqual({ user, status: 401 });
      expect(await res.text()).not.toContain("configured");
    }
  });

  it("one saved app of a group reads as saved for every app of the group", async () => {
    const { getApps } = await import("../../apps/registry.js");
    const google = getApps()
      .filter((a) => a.configurable?.group === "google")
      .map((a) => a.id);
    expect(google.length).toBeGreaterThan(1);
    expect(
      (
        await put(
          { clientId: "g-client", clientSecret: FIRST },
          undefined,
          "gmail",
        )
      ).status,
    ).toBe(200);
    const { of, body } = await list();
    for (const id of google) {
      expect({ id, row: of(id) }).toMatchObject({
        id,
        row: {
          configured: true,
          hasClientSecret: true,
          group: { id: "google", name: "Google" },
        },
      });
    }
    expect(
      body.data.filter((row) => row.configured).map((row) => row.provider),
    ).toHaveLength(google.length);
    // A row saved under one app's own id, from before groups: that app only.
    await db.appConfig.create({
      data: {
        scope: "organization",
        organizationId: ORG,
        provider: "jira",
        enabled: false,
        settings: { clientId: "old-client" },
      },
    });
    const after = await list();
    expect(after.of("jira")).toMatchObject({
      configured: true,
      enabled: false,
      hasClientSecret: false,
    });
    expect(after.of("confluence")?.configured).toBe(false);
    expect(after.text).not.toContain("old-client");
  });

  it("says whether the server has its own app, and never its settings", async () => {
    const idName = "GITHUB_CLIENT_ID";
    const secretName = "GITHUB_CLIENT_SECRET";
    const names = [idName, secretName];
    const kept = names.map((name) => process.env[name]);
    try {
      for (const name of names) delete process.env[name];
      expect((await list()).of("github")?.serverApp).toBe(false);
      // One of the two is not an app.
      process.env[idName] = made("server-client-id");
      expect((await list()).of("github")?.serverApp).toBe(false);
      process.env[secretName] = made("server-client-value");
      const { text, of } = await list();
      expect(of("github")).toMatchObject({
        serverApp: true,
        configured: false,
      });
      expect(of(APP)?.serverApp).toBe(false);
      expect(text).not.toContain(made("server-client-id"));
      expect(text).not.toContain(made("server-client-value"));
      for (const name of names) expect(text).not.toContain(name);
    } finally {
      names.forEach((name, i) => {
        const value = kept[i];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      });
    }
  });

  it("the list needs a signed-in member, and a key that may manage", async () => {
    expect((await app.request("/v2/org/apps")).status).toBe(401);
    const { createManagingKey } =
      await import("../../services/managing-key-service.js");
    const keyOf = async (permissions: ("manage" | "approve")[]) => {
      const key = await createManagingKey({
        organizationId: ORG,
        userId: OWNER,
        name: `l-${permissions.join("-")}`,
        permissions,
        expiresAt: null,
        createdVia: "api",
      });
      return { authorization: `Bearer ${key.token}` };
    };
    await put({ clientId: "our-client", clientSecret: FIRST });
    const refused = await app.request("/v2/org/apps", {
      headers: await keyOf(["approve"]),
    });
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain("configured");
    // A managing key reads its own organization's list.
    expect((await list(await keyOf(["manage"]))).of(APP)?.configured).toBe(
      true,
    );
    await db.organizationMember.updateMany({
      where: { organizationId: ORG, userId: OWNER },
      data: { status: "suspended" },
    });
    const suspended = await app.request("/v2/org/apps", {
      headers: session(OWNER, ORG),
    });
    expect(suspended.status).not.toBe(200);
    expect(await suspended.text()).not.toContain("configured");
  });

  it("refuses an app it does not know, and one that takes no settings", async () => {
    const { getApps } = await import("../../apps/registry.js");
    const plain = getApps().find((entry) => !entry.configurable);
    expect(plain).toBeDefined();
    for (const provider of [`${P}no-such-app`, plain?.id ?? ""]) {
      for (const method of ["GET", "PUT", "DELETE"] as const) {
        const res = await call(
          method,
          provider,
          method === "PUT" ? { fields: { clientId: "x" } } : undefined,
        );
        expect({ provider, method, status: res.status }).toEqual({
          provider,
          method,
          status: 404,
        });
      }
    }
    expect(await db.appConfig.count({ where: { organizationId: ORG } })).toBe(
      0,
    );
    expect(flushed).toEqual([]);
  });

  it("refuses a body it does not know, and saves nothing", async () => {
    for (const body of [
      {},
      { fields: "clientId" },
      { fields: { clientId: 7 } },
      { fields: { clientId: "x", notAField: "y" } },
      { fields: { clientId: "x" }, extra: true },
      { clientId: "x", clientSecret: FIRST },
    ]) {
      const res = await call("PUT", APP, body);
      expect({ body, status: res.status }).toEqual({ body, status: 422 });
      expect(await res.text()).not.toContain(FIRST);
    }
    expect(await db.appConfig.count({ where: { organizationId: ORG } })).toBe(
      0,
    );
    expect(await auditRows(ORG)).toEqual([]);
    expect(flushed).toEqual([]);
  });

  it("needs a signed-in member, and a key that may manage", async () => {
    for (const method of ["GET", "PUT", "DELETE"] as const) {
      const res = await app.request(`/v2/org/apps/${APP}`, { method });
      expect({ method, status: res.status }).toEqual({ method, status: 401 });
    }
    const { createManagingKey } =
      await import("../../services/managing-key-service.js");
    const keyOf = async (permissions: ("manage" | "approve")[]) => {
      const key = await createManagingKey({
        organizationId: ORG,
        userId: OWNER,
        name: `k-${permissions.join("-")}`,
        permissions,
        expiresAt: null,
        createdVia: "api",
      });
      return { authorization: `Bearer ${key.token}` };
    };
    const approve = await keyOf(["approve"]);
    for (const method of ["GET", "PUT", "DELETE"] as const) {
      const res = await call(
        method,
        APP,
        method === "PUT" ? { fields: { clientId: "x" } } : undefined,
        approve,
      );
      expect({ method, status: res.status }).toEqual({ method, status: 403 });
    }
    expect(await db.appConfig.count({ where: { organizationId: ORG } })).toBe(
      0,
    );
    // A managing key acts for its own organization.
    const manage = await keyOf(["manage"]);
    expect(
      (await put({ clientId: "key-client", clientSecret: FIRST }, manage))
        .status,
    ).toBe(200);
    expect((await read(APP, manage)).settings).toEqual({
      clientId: "key-client",
    });
    expect((await read(APP, session(OTHER, OTHER_ORG))).configured).toBe(false);
    // A suspended member reads and changes nothing.
    await db.organizationMember.updateMany({
      where: { organizationId: ORG, userId: OWNER },
      data: { status: "suspended" },
    });
    for (const method of ["GET", "DELETE"] as const) {
      expect((await call(method, APP)).status).not.toBe(
        method === "GET" ? 200 : 204,
      );
    }
    expect(await db.appConfig.count({ where: { organizationId: ORG } })).toBe(
      1,
    );
  });
});

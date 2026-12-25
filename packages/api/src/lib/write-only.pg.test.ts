/**
 * V-12, write-only: no GET the API mounts returns a stored value.
 *
 * Seeds a workspace secret, an org secret, and an app connection's and an
 * app config's credentials in both scopes, each encrypted through the real
 * crypto with a value of known text. Then calls every GET the app mounts on
 * `/v1` and `/v2` (the router's own route list, the one `mountedV2Routes`
 * reads for the OpenAPI check, never a hand list) and fails if a value, or
 * any slice of 8 or more characters of it, appears in an answer.
 *
 * Every GET is called four ways: a signed-in session on the workspace, the
 * same session on the organization, the gateway's shared secret, and the
 * token of an agent session started on the seeded vault. Path parameters
 * are filled per route with the seeded
 * id that route names, so a detail route reads a real row. A `/v2` service is a
 * key or an app and the walk fills one id per path, so the test's last loop
 * reads the app as well and scans those answers too.
 *
 * A walk only proves what it reaches. So every GET must answer 200 to at
 * least one call, or sit in `NOT_REACHED` with its reason. That list is
 * compared exactly: a new route the walk cannot reach fails the test, and so
 * does a listed route that starts answering.
 *
 * Some stored credentials are not secrets a person typed, and one GET
 * still returns one: the new key of a terminal sign-in (once). Each is seeded with
 * known text, and `RETURNS_A_CREDENTIAL` pins exactly which GETs return which
 * one, with the reason and what removes it. Any other route returning one
 * fails. A managing key's token is seeded too: no GET may return it. So is
 * an agent session's token, made by starting one: no GET may return it.
 * An agent's sign-up is started as well, and the walk calls as its key: no
 * GET may return that key, the sign-up's claim token or its code.
 *
 * Creates and updates: the plan asks for GETs. One test covers only
 * the seven writes that take a stored value from the caller (a secret or an
 * app's client secret, in both scopes, and a key added to a vault on `/v2`):
 * none echoes what it was sent. Every
 * other POST, PUT and PATCH is not checked here. Three POSTs return a new
 * credential once by design (`/v2/agent-sessions`,
 * `/v1/user/api-key/regenerate`, `/v2/keys`).
 */
import { createHash, randomBytes } from "node:crypto";
import { OLD_CA } from "../testing/gateway-ca-fixture.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import { z } from "zod";
import type { ApiEnv } from "../types";
import { proofDatabaseUrl } from "../testing/pg-proof.js";
import { seedOldKey } from "../testing/old-key.js";

const PROOF_URL = proofDatabaseUrl();

const P = "wo-proof-";
const ORG = `${P}org`;
const WS = `${P}ws`;
const USER = `${P}user`;
const SEEDED_SESSION = `${P}agent-session`;
const SECRET_WS = `${P}secret-ws`;
const SECRET_ORG = `${P}secret-org`;
const CONN = `${P}conn`;
const CONN_ORG = `${P}conn-org`;
const CONFIG = `${P}config`;
const CONFIG_ORG = `${P}config-org`;
const RULE_ORG = `${P}rule-org`;
const SOURCE = `${P}source`;
const API_KEY_ROW = `${P}api-key`;
const IMAGE_KEY = "ab".repeat(16);
const SESSION = "Bearer wo-proof-session";

// Values of known text: a tag, then 43 characters derived from it, so every
// 8-character slice belongs to one value only (a test below checks that).
// Built at run time so no key-shaped literal sits in the file.
const known = (tag: string) =>
  `${tag}-${createHash("sha256").update(`wo-proof ${tag}`).digest("base64url")}`;
const VALUES = {
  workspaceSecret: known("wsval"),
  orgSecret: known("orgval"),
  connectionToken: known("conntok"),
  orgConnectionToken: known("octoken"),
  configSecret: known("cfgsec"),
  orgConfigSecret: known("orgcfg"),
  sourcePairing: known("srcpair"),
};
/** What the write test sends: never seeded, so only an echo can return it. */
const SENT = {
  createdSecret: known("newval"),
  updatedSecret: known("updval"),
  createdOrgSecret: known("neworg"),
  updatedOrgSecret: known("updorg"),
  configSecret: known("newcfg"),
  orgConfigSecret: known("newocf"),
  createdService: known("newitm"),
  orgAppSecret: known("newoap"),
};
const GATEWAY_SECRET = known("gwsecret");
const API_KEY = `oc_${known("apikey")}`;
const CLI_CODE = `${P}cli-code`;
const HELD_REQUEST = `${P}held-request`;
const CLI_SESSION = `${P}cli-session`;
const CLI_TOKEN = known("clihand");
/** A machine of the seeded vault, so the walk also calls as a machine. */
const MACHINE = `${P}machine`;
/** The person's device, signed in by `onecli login`. */
const CLI_DEVICE = `${P}cli-device`;
/** What the walk's agent sign-up calls its machine: the clean-up finds it by this. */
const SIGNUP_NAME = `${P}signup`;

/** Every 8-character slice of a value (8 is the shortest the rule bans). */
const slicesOf = (value: string) =>
  Array.from({ length: value.length - 7 }, (_, i) => value.slice(i, i + 8));

const SLICES = [...Object.values(VALUES), ...Object.values(SENT)].flatMap(
  slicesOf,
);

/** The first value slice a body holds, or null. */
export const leakIn = (body: string, slices: readonly string[] = SLICES) =>
  slices.find((s) => body.includes(s)) ?? null;

/** A path parameter's stand-in: the seeded id it names. */
const PARAMS: Record<string, string> = {
  secretId: SECRET_WS,
  connectionId: CONN,
  workspaceId: WS,
  provider: "github",
  group: "google",
  imageKey: IMAGE_KEY,
};

/** Where one name means another thing on one route. `:id` has no default:
 * each route that takes one says which row it is. */
const PARAMS_FOR: Record<string, Record<string, string>> = {
  "/v1/credential-stubs/:agent": { agent: "codex" },
  "/v1/org/policy/rules/:id": { id: RULE_ORG },
  // On /v2 a vault is the seeded workspace and a service is a row in it.
  "/v2/vaults/:id": { id: WS },
  "/v2/vaults/:id/services": { id: WS },
  "/v2/vaults/:id/requested-services": { id: WS },
  "/v2/vaults/:id/llm-key-order": { id: WS },
  "/v2/vaults/:id/llm-key-rests": { id: WS },
  "/v2/vaults/:id/sources": { id: WS },
  "/v2/sources/:id": { id: SOURCE },
  "/v2/sources/:id/entries": { id: SOURCE },
  "/v2/services/:id": { id: SECRET_WS },
  "/v2/services/:id/permissions": { id: SECRET_WS },
  "/v2/services/:id/versions": { id: SECRET_WS },
  // A connect form's saved fields are a connection's: the vault's seeded
  // one, and the organization's own.
  "/v2/services/:id/connect-fields": { id: CONN },
  "/v2/org/connections/:id/connect-fields": { id: CONN_ORG },
  "/v2/agent-sessions/:id": { id: SEEDED_SESSION },
  "/v2/agent-sessions/me/approvals/:id": { id: HELD_REQUEST },
  "/v2/vaults/:id/machines": { id: WS },
  "/v2/machines/:id": { id: MACHINE },
  "/v2/machines/:id/auth-keys": { id: MACHINE },
  "/v2/me/devices/:id": { id: CLI_DEVICE },
  "/v2/org/rules/:id": { id: RULE_ORG },
  // No such request: see NOT_REACHED.
  "/v2/mcp-authorizations/:id": { id: "wo-proof-no-request" },
  "/v2/organization-logos/:organizationId/:key": {
    organizationId: ORG,
    key: IMAGE_KEY,
  },
  "/v2/vault-logos/:vaultId/:key": { vaultId: WS, key: IMAGE_KEY },
  // One of the files the skill's page names. It reads nothing stored.
  "/v2/skill/:file": { file: "run.md" },
  "/v1/org/apps/github-app/connections/:connectionId/repositories": {
    connectionId: CONN_ORG,
  },
};

/** A query a route needs before it reads anything. */
const QUERY_FOR: Record<string, string> = {
  "/v1/auth/cli/poll": `?code=${CLI_CODE}`,
  "/v1/policy/effective-app-permissions": "?provider=github",
  "/v1/org/policy/effective-app-permissions": "?provider=github",
  // The seeded source is a Bitwarden one: it is searched by website.
  "/v2/sources/:id/entries": "?search=example.com",
};

const fill = (path: string, extra: Record<string, string> = {}) =>
  path.replace(/:([A-Za-z]+)\??/g, (_, name: string) => {
    const value = extra[name] ?? PARAMS_FOR[path]?.[name] ?? PARAMS[name];
    if (value === undefined) {
      throw new Error(`no stand-in for :${name} in ${path}`);
    }
    return value;
  });

/**
 * The GETs no call of the walk gets a 200 from, each with why. Compared
 * exactly. Their answers (body and headers) are still scanned, but the test
 * does not prove their success path holds no stored value.
 */
const NOT_REACHED: Record<string, string> = {
  "/v1/user/api-key":
    "Always answers 410: no key is stored in plain, so there is none to show.",
  "/v1/apps/:provider/authorize":
    "Success is a redirect (302) to the provider's consent page, never a 200.",
  "/v1/org/apps/:provider/authorize":
    "Success is a redirect (302) to the provider's consent page, never a 200.",
  "/v1/apps/:provider/callback":
    "Needs the state this server signed and a code from the provider. Every answer is a redirect.",
  "/v1/apps/oauth/:group/callback":
    "Needs the state this server signed and a code from the provider. Every answer is a redirect.",
  "/v1/apps/remote-mcp/authorize":
    "Success is a redirect (302) to the MCP server's sign-in page, never a 200. remote-mcp.pg.test.ts reads it.",
  "/v1/apps/remote-mcp/callback":
    "Needs the state this server signed and a code from the MCP server. Every answer is a redirect.",
  "/v1/apps/github-app/connections/:connectionId/repositories":
    "Reads the repository list live from GitHub with an installation key. The test dials nothing.",
  "/v1/org/apps/github-app/connections/:connectionId/repositories":
    "Reads the repository list live from GitHub with an installation key. The test dials nothing.",
  "/v1/favicon":
    "Fetches an icon from the network for a domain in the query. It reads no stored row.",
  "/v2/mcp-authorizations/:id":
    "Answers a signed-in person only, and only after the chat app's identity document is read from the network. The test dials nothing. mcp-authorizations.pg.test.ts compares the whole answer.",
};

/**
 * The GETs that return a stored credential today, which one, why, and what
 * removes it. Compared exactly: any other GET returning one fails, and so
 * does a listed GET that stops.
 */
const RETURNS_A_CREDENTIAL: Record<
  string,
  { returns: string[]; reason: string; removedBy: string }
> = {
  "/v1/auth/cli/poll": {
    returns: ["cliHandOff"],
    reason:
      "A terminal sign-in collects its new device key here, once, with the code it holds. The stored copy is cleared by that read.",
    removedBy: "Nothing: the install scripts still sign in through it.",
  },
};

/** The paths with no 200 among their answers. */
export const notReached = (answers: ReadonlyMap<string, readonly number[]>) =>
  [...answers]
    .filter(([, statuses]) => !statuses.includes(200))
    .map(([path]) => path)
    .sort();

const idOf = z.object({ id: z.string() });

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Hono<ApiEnv>;
let managingKeyId = "";
let managingKeyToken = "";
let authKeyToken = "";
let deviceKeyToken = "";
/** The walk's agent sign-up: its key, and what proves a claim of it. */
let signup = { key: "", claimToken: "", code: "" };

const cleanup = async () => {
  // The agent sign-up first: its unclaimed account and its row, by the
  // hourly clean-up's own deletion.
  const { endUnclaimedSignup } =
    await import("../services/agent-signup-service.js");
  const signups = await db.signup.findMany({
    where: { name: SIGNUP_NAME },
    select: { id: true, organizationId: true, placeholderUserId: true },
  });
  for (const row of signups) await endUnclaimedSignup(row);
  await db.auditLog.deleteMany({ where: { userId: USER } });
  await db.cliAuthSession.deleteMany({ where: { code: CLI_CODE } });
  await db.identity.deleteMany({
    where: { id: { in: [MACHINE, CLI_DEVICE] } },
  });
  await db.managingKey.deleteMany({ where: { userId: USER } });
  await db.policyRuleV2.deleteMany({ where: { organizationId: ORG } });
  await db.appConnection.deleteMany({
    where: { OR: [{ workspaceId: WS }, { organizationId: ORG }] },
  });
  await db.appConfig.deleteMany({
    where: { OR: [{ workspaceId: WS }, { organizationId: ORG }] },
  });
  await db.secret.deleteMany({
    where: { OR: [{ workspaceId: WS }, { organizationId: ORG }] },
  });
  await db.requestLog.deleteMany({ where: { workspaceId: WS } });
  await db.vaultConnection.deleteMany({ where: { workspaceId: WS } });
  // Deleting the vault deletes its agent sessions, the seeded one and the
  // one the walk starts.
  await db.workspace.deleteMany({ where: { id: WS } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.organization.deleteMany({ where: { id: ORG } });
  await db.user.deleteMany({ where: { id: USER } });
};

const asWorkspace = { authorization: SESSION, "x-workspace-id": WS };
const asOrganization = { authorization: SESSION, "x-organization-id": ORG };

/**
 * An answer's text. A stream of events (`GET /v2/changes`) never ends by
 * itself, so its first event is read and the stream is closed: that is
 * what it says before anything happens.
 */
const textOf = async (res: Response): Promise<string> => {
  const stream = res.headers.get("content-type")?.includes("text/event-stream");
  if (!stream || !res.body) return res.text();
  const reader = res.body.getReader();
  try {
    const { value } = await reader.read();
    return new TextDecoder().decode(value);
  } finally {
    await reader.cancel();
  }
};

describe.skipIf(!PROOF_URL)("no GET returns a stored value (V-12)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.CREDENTIAL_PEPPER_SECRET ??=
      "pg-proof-credential-pepper-0123456789ab";
    process.env.GATEWAY_INTERNAL_SECRET = GATEWAY_SECRET;
    // The routes for the gateway's certificates answer only when there is one.
    process.env.GATEWAY_CA_CERT = OLD_CA;
    // The egress feed answers only when a list is set (a documentation address).
    process.env.EGRESS_IPV4_ADDRESSES = "192.0.2.1";
    process.env.OAUTH_STATE_SECRET = known("oauthstate");
    ({ db } = await import("@onecli/db"));
    const { createApiApp } = await import("../app.js");
    const { initSessionEnforcer } =
      await import("../providers/session-enforcer.js");
    const { testCapabilities } =
      await import("../testing/build-capabilities.js");
    initSessionEnforcer(async () => null);
    app = createApiApp(
      {
        getSession: async (request) =>
          request.headers.get("authorization") === SESSION
            ? { id: `${USER}-auth`, email: `${USER}@example.com` }
            : null,
      },
      {
        // Stand-ins for what a build passes, so every route has what it
        // reads on either edition. Each allows everything: the walk is
        // about what an answer holds, never about who may ask.
        hooks: {
          capabilities: testCapabilities(false),
          accessCheck: {
            roleOf: async () => "owner",
            canUseVault: async () => true,
            anotherOwnerOf: async () => null,
            seesOrgRules: async () => true,
          },
          appFilter: { getAvailableProviders: async () => null },
          sessionThrottle: async (_c, next) => next(),
          resourceHooks: {
            beforeStartAgentSession: async () => {},
            beforeCreateSecret: async () => {},
            beforeCreateWorkspace: async () => {},
            workspaceLimit: async () => ({
              current: 0,
              limit: Infinity,
              plan: "wo-proof",
            }),
          },
        },
      },
    );
    const { getCrypto } = await import("../providers/crypto.js");
    const crypto = getCrypto();
    // Every seeded value is sealed for the row it is stored in, as the
    // services seal it. A workspace row's organization is its workspace's.
    const { ciphertextOwner } = await import("./ciphertext-owners.js");

    await cleanup();
    await db.user.create({
      data: {
        id: USER,
        email: `${USER}@example.com`,
        externalAuthId: `${USER}-auth`,
        emailVerified: true,
      },
    });
    await db.organization.create({
      data: { id: ORG, name: ORG, slug: ORG },
    });
    // The organization's logo, so its public read answers a row.
    await db.organizationLogo.create({
      data: {
        organizationId: ORG,
        data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        mime: "image/png",
        key: IMAGE_KEY,
      },
    });
    await db.organizationMember.create({
      data: {
        organizationId: ORG,
        userId: USER,
        userEmail: `${USER}@example.com`,
        role: "owner",
      },
    });
    const { vaultAccessProfileCreate } =
      await import("../services/access-profile-service.js");
    await db.workspace.create({
      data: {
        id: WS,
        name: WS,
        organizationId: ORG,
        // What every real vault has: without it a /v2 service write is refused.
        accessProfile: vaultAccessProfileCreate(ORG),
        // Its image, so the public image read answers a row.
        logo: {
          create: {
            data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            mime: "image/png",
            key: IMAGE_KEY,
          },
        },
      },
    });
    // An agent session on the vault, so the request in the log names a
    // real one. Its token parts are random: nothing reads them here.
    await db.agentSession.create({
      data: {
        id: SEEDED_SESSION,
        organizationId: ORG,
        vaultId: WS,
        name: SEEDED_SESSION,
        tokenId: `${P}token-id`,
        secretHash: createHash("sha256").update(SEEDED_SESSION).digest("hex"),
        startedByUserId: USER,
        startedVia: "dashboard",
      },
    });
    // One request in the log, so the log read answers a row, not an empty
    // page. Its service ids are the seeded rows.
    await db.requestLog.create({
      data: {
        workspaceId: WS,
        agentSessionId: SEEDED_SESSION,
        method: "GET",
        host: "api.example.com",
        path: "/things",
        provider: "github",
        status: 200,
        latencyMs: 12,
        injectionCount: 1,
        decision: "allowed",
        serviceIds: [SECRET_WS, CONN],
      },
    });
    // One paired secret manager. Its pairing data is the planted value,
    // in the field the gateway keeps it in.
    await db.vaultConnection.create({
      data: {
        id: SOURCE,
        workspaceId: WS,
        provider: "bitwarden",
        name: "wo-proof source",
        status: "paired",
        connectionData: { encrypted: VALUES.sourcePairing },
      },
    });
    // An old key is stored as its hash only, so no read can return it.
    await seedOldKey({
      id: API_KEY_ROW,
      key: API_KEY,
      userId: USER,
      organizationId: ORG,
      workspaceId: WS,
    });
    const { createManagingKey } =
      await import("../services/managing-key-service.js");
    const made = await createManagingKey({
      organizationId: ORG,
      userId: USER,
      name: "wo proof",
      permissions: ["manage"],
      expiresAt: null,
      createdVia: "api",
    });
    managingKeyId = made.key.id;
    managingKeyToken = made.token;
    // A machine of the vault with a real auth key, so the walk also calls
    // as the machine.
    await db.identity.create({
      data: { id: MACHINE, organizationId: ORG, vaultId: WS, name: "ci" },
    });
    const { createAuthKeyInTx } =
      await import("../services/auth-key-service.js");
    const authKey = await db.$transaction((tx) =>
      createAuthKeyInTx(tx, {
        machine: { id: MACHINE, organizationId: ORG },
        name: "ci key",
        expiresAt: new Date(Date.now() + 600_000),
        createdByUserId: USER,
        createdByKeyId: null,
      }),
    );
    authKeyToken = authKey.token;
    // A sign-in from the CLI that was confirmed and not yet collected:
    // the person's device, its device key, sealed until the poll. A real
    // device key, so the walk also calls as the device.
    await db.identity.create({
      data: {
        id: CLI_DEVICE,
        organizationId: ORG,
        userId: USER,
        name: "Device",
      },
    });
    const { signInDeviceInTx } = await import("../services/device-service.js");
    const signedIn = await db.$transaction((tx) =>
      signInDeviceInTx(
        tx,
        {
          organizationId: ORG,
          userId: USER,
          deviceId: CLI_DEVICE,
          deviceName: null,
          agentKind: null,
          useOnly: false,
        },
        new Date(),
      ),
    );
    deviceKeyToken = signedIn.token;
    // An agent's sign-up, unclaimed, so the walk also calls as its key. The
    // address is this run's own (the documentation range): one address may
    // sign up 20 times an hour, and no earlier run uses that up.
    const { startSignup } = await import("../services/agent-signup-service.js");
    const [high, low] = [randomBytes(2), randomBytes(2)].map((bytes) =>
      bytes.toString("hex"),
    );
    const signedUp = await startSignup({
      computer: "person",
      name: SIGNUP_NAME,
      address: `2001:db8:${high}:${low}::1`,
    });
    if (signedUp.kind !== "started") {
      throw new Error(`the sign-up did not start: ${signedUp.kind}`);
    }
    signup = {
      key: signedUp.started.key,
      claimToken: signedUp.started.claimToken,
      code: signedUp.started.code,
    };
    await db.cliAuthSession.create({
      data: {
        // The id is set here so the copy is sealed for its own row.
        id: CLI_SESSION,
        code: CLI_CODE,
        status: "confirmed",
        keyCiphertext: await crypto.encrypt(
          JSON.stringify({ deviceKey: CLI_TOKEN }),
          ciphertextOwner("cliAuthSession", ORG, CLI_SESSION),
        ),
        deviceKeyId: signedIn.key.id,
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    await db.secret.create({
      data: {
        id: SECRET_WS,
        name: "ws secret",
        type: "generic",
        hostPattern: "api.example.com",
        encryptedValue: await crypto.encrypt(
          VALUES.workspaceSecret,
          ciphertextOwner("secret", ORG, SECRET_WS),
        ),
        workspaceId: WS,
      },
    });
    await db.secret.create({
      data: {
        id: SECRET_ORG,
        name: "org secret",
        type: "generic",
        hostPattern: "api.example.com",
        encryptedValue: await crypto.encrypt(
          VALUES.orgSecret,
          ciphertextOwner("secret", ORG, SECRET_ORG),
        ),
        organizationId: ORG,
        scope: "organization",
      },
    });
    await db.appConnection.create({
      data: {
        id: CONN,
        provider: "github",
        workspaceId: WS,
        credentials: await crypto.encrypt(
          JSON.stringify({ access_token: VALUES.connectionToken }),
          ciphertextOwner("appConnection", ORG, CONN),
        ),
        metadata: { username: "wo-proof" },
      },
    });
    await db.appConnection.create({
      data: {
        id: CONN_ORG,
        provider: "github",
        organizationId: ORG,
        scope: "organization",
        credentials: await crypto.encrypt(
          JSON.stringify({ access_token: VALUES.orgConnectionToken }),
          ciphertextOwner("appConnection", ORG, CONN_ORG),
        ),
        metadata: { username: "wo-proof-org" },
      },
    });
    await db.appConfig.create({
      data: {
        id: CONFIG,
        provider: "github",
        workspaceId: WS,
        enabled: true,
        credentials: await crypto.encrypt(
          JSON.stringify({ clientSecret: VALUES.configSecret }),
          ciphertextOwner("appConfig", ORG, CONFIG),
        ),
        settings: { clientId: "wo-proof-client" },
      },
    });
    await db.appConfig.create({
      data: {
        id: CONFIG_ORG,
        provider: "github",
        organizationId: ORG,
        scope: "organization",
        enabled: true,
        credentials: await crypto.encrypt(
          JSON.stringify({ clientSecret: VALUES.orgConfigSecret }),
          ciphertextOwner("appConfig", ORG, CONFIG_ORG),
        ),
        settings: { clientId: "wo-proof-org-client" },
      },
    });
    await db.policyRuleV2.create({
      data: {
        id: RULE_ORG,
        scope: "organization",
        organizationId: ORG,
        status: "draft",
        generation: 0,
        priority: 1,
        source: "custom",
        name: "wo proof rule",
        action: "block",
        targets: {
          create: [{ kind: "network", hostPattern: "wo.example.test" }],
        },
      },
    });
  }, 60_000);

  afterAll(async () => {
    if (db) await cleanup();
  });

  it("the leak check sees a value and its slices (negative control)", () => {
    const value = VALUES.workspaceSecret;
    expect(leakIn(JSON.stringify({ value }))).not.toBeNull();
    expect(leakIn(`...${value.slice(5, 13)}...`)).not.toBeNull();
    expect(leakIn(JSON.stringify({ preview: "\u2022".repeat(8) }))).toBeNull();
  });

  it("no two known values share a slice (the check cannot blame the wrong one)", () => {
    const named: Record<string, string> = {
      ...VALUES,
      ...SENT,
      apiKey: API_KEY,
      cliHandOff: CLI_TOKEN,
      gatewaySecret: GATEWAY_SECRET,
    };
    const owner = new Map<string, string>();
    const shared: string[] = [];
    for (const [name, value] of Object.entries(named)) {
      for (const slice of new Set(slicesOf(value))) {
        const first = owner.get(slice);
        if (first !== undefined) shared.push(`${first} and ${name}: ${slice}`);
        owner.set(slice, name);
      }
    }
    expect(shared).toEqual([]);
  });

  it("the reach check names a path with no 200 (negative control)", () => {
    expect(
      notReached(
        new Map([
          ["/v1/a", [401, 200]],
          ["/v1/b", [401, 404, 400]],
          ["/v1/c", []],
        ]),
      ),
    ).toEqual(["/v1/b", "/v1/c"]);
  });

  it("a create or an update of a stored value never echoes it", async () => {
    const send = async (
      method: "POST" | "PATCH" | "PUT",
      path: string,
      headers: Record<string, string>,
      body: Record<string, unknown>,
    ) => {
      const res = await app.request(path, {
        method,
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      // The answer's headers count too.
      const text = await res.text();
      const seen = [text, ...res.headers.values()].join("\n");
      expect(leakIn(seen), `${method} ${path}`).toBeNull();
      return { status: res.status, text };
    };
    const secretBody = (name: string, value: string) => ({
      name,
      type: "generic",
      value,
      hostPattern: "api.example.com",
      injectionConfig: { headerName: "x-wo-proof" },
    });

    const made = await send(
      "POST",
      "/v1/secrets",
      asWorkspace,
      secretBody("wo made", SENT.createdSecret),
    );
    expect(made.status, made.text).toBe(201);
    const madeId = idOf.parse(JSON.parse(made.text)).id;
    const updated = await send("PATCH", `/v1/secrets/${madeId}`, asWorkspace, {
      value: SENT.updatedSecret,
    });
    expect(updated.status, updated.text).toBe(200);

    const madeOrg = await send(
      "POST",
      "/v1/org/secrets",
      asOrganization,
      secretBody("wo made org", SENT.createdOrgSecret),
    );
    expect(madeOrg.status, madeOrg.text).toBe(201);
    const madeOrgId = idOf.parse(JSON.parse(madeOrg.text)).id;
    const updatedOrg = await send(
      "PATCH",
      `/v1/org/secrets/${madeOrgId}`,
      asOrganization,
      { value: SENT.updatedOrgSecret },
    );
    expect(updatedOrg.status, updatedOrg.text).toBe(200);

    // Another app than the seeded one: saving an app's settings disconnects
    // that app's connections, and the walk needs the seeded ones.
    const config = await send("POST", "/v1/apps/gitlab/config", asWorkspace, {
      clientId: "wo-proof-client",
      clientSecret: SENT.configSecret,
    });
    expect(config.status, config.text).toBe(201);
    const orgConfig = await send(
      "POST",
      "/v1/org/apps/gitlab/config",
      asOrganization,
      { clientId: "wo-proof-org-client", clientSecret: SENT.orgConfigSecret },
    );
    expect(orgConfig.status, orgConfig.text).toBe(201);
    // The same settings through /v2, which answers them back without
    // the secret.
    const orgApp = await send("PUT", "/v2/org/apps/gitlab", asOrganization, {
      fields: {
        clientId: "wo-proof-org-client",
        clientSecret: SENT.orgAppSecret,
      },
    });
    expect(orgApp.status, orgApp.text).toBe(200);
    expect(orgApp.text).toContain("wo-proof-org-client");

    // The /v2 write that takes a value: a key added to a vault.
    const service = await send(
      "POST",
      `/v2/vaults/${WS}/services`,
      asOrganization,
      {
        kind: "api_key",
        name: "wo made service",
        value: SENT.createdService,
        hostPattern: "api.example.com",
        injectionConfig: { headerName: "x-wo-proof" },
      },
    );
    expect(service.status, service.text).toBe(201);
    const serviceId = idOf.parse(JSON.parse(service.text)).id;

    // The writes landed: the rows hold what was sent, encrypted.
    // Each opens for its own row, in the organization the row itself names.
    const { getCrypto } = await import("../providers/crypto.js");
    const { scopedOwner } = await import("./ciphertext-owners.js");
    const stored = await db.secret.findUniqueOrThrow({
      where: { id: madeId },
      select: { encryptedValue: true, organizationId: true, workspaceId: true },
    });
    expect(
      await getCrypto().decrypt(
        stored.encryptedValue ?? "",
        await scopedOwner("secret", stored, madeId),
      ),
    ).toBe(SENT.updatedSecret);
    const storedService = await db.secret.findUniqueOrThrow({
      where: { id: serviceId },
      select: { encryptedValue: true, organizationId: true, workspaceId: true },
    });
    expect(
      await getCrypto().decrypt(
        storedService.encryptedValue ?? "",
        await scopedOwner("secret", storedService, serviceId),
      ),
    ).toBe(SENT.createdService);
  }, 60_000);

  it("walks every mounted GET: each is reached, and none holds a value", async () => {
    const paths = new Set<string>();
    for (const r of app.routes) {
      if (r.method !== "GET") continue;
      if (!r.path.startsWith("/v1/") && !r.path.startsWith("/v2/")) continue;
      paths.add(r.path);
    }
    // The walk reads the real router: both surfaces are there.
    expect([...paths].some((p) => p.startsWith("/v1/secrets"))).toBe(true);
    expect([...paths].some((p) => p.startsWith("/v2/"))).toBe(true);

    // The waiting requests and a source's state and entries are read from
    // the gateway, which the test does not run. This stands in for those
    // calls, by the api's own door or by a person's key, and passes every
    // other one through. It answers a held request with a stored value
    // where a header, a body and a preview would be: none may reach an
    // answer.
    const realFetch = globalThis.fetch;
    const gateway = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const sourceDoor = /\/internal\/sources\/(status|entries)$/.exec(
          String(input),
        );
        if (sourceDoor?.[1] === "status") {
          return Response.json({ connected: true, problem: null });
        }
        if (sourceDoor?.[1] === "entries") {
          return Response.json({
            entries: [
              {
                id: `${P}item`,
                kind: "item",
                name: "Example",
                detail: "example.com",
                ref: null,
              },
            ],
          });
        }
        const approvalDoor =
          /\/(?:v1|internal)\/approvals\/(pending|session|[^/?]+\/outcome)\?/.exec(
            String(input),
          );
        if (!approvalDoor) return realFetch(input, init);
        // The call as the gateway holds it, for whoever the door is asked
        // about: a person's list names the seeded session, a session's own
        // doors name that session.
        const held = {
          id: HELD_REQUEST,
          workspaceId: WS,
          method: "POST",
          host: "api.example.com",
          path: "/things",
          headers: { cookie: VALUES.connectionToken },
          bodyPreview: VALUES.workspaceSecret,
          rawBody: { text: VALUES.orgSecret, truncated: false },
          summary: { action: "Make a thing", details: [] },
          session: {
            id:
              new URL(String(input)).searchParams.get("sessionId") ??
              SEEDED_SESSION,
            name: SEEDED_SESSION,
          },
        };
        if (approvalDoor[1] === "pending" || approvalDoor[1] === "session") {
          return Response.json({ requests: [held] });
        }
        return Response.json({
          ...held,
          state: "waiting",
          createdAt: "2026-01-01T00:00:00Z",
          expiresAt: "2026-01-01T00:15:00Z",
          answer: null,
          readAgain: false,
        });
      });

    // An agent session on the seeded vault with every service of it. Its
    // start answer is the one place its token may appear.
    const startedSession = await app.request("/v2/agent-sessions", {
      method: "POST",
      headers: { ...asOrganization, "content-type": "application/json" },
      body: JSON.stringify({ vaultId: WS, services: "all", name: "walker" }),
    });
    expect(startedSession.status).toBe(201);
    const { id: sessionId, token: sessionToken } = z
      .object({ id: z.string(), token: z.string().startsWith("oc_agent_") })
      .parse(await startedSession.json());
    // Its secret part, after the prefix and the id that is safe to log.
    const sessionTokenSecret = sessionToken.split("_").at(-1) ?? "";
    expect(sessionTokenSecret.length).toBeGreaterThanOrEqual(32);
    const asSession = { authorization: `Bearer ${sessionToken}` };
    const asSignup = { authorization: `Bearer ${signup.key}` };

    const callers: Record<string, string>[] = [
      asWorkspace,
      asOrganization,
      { "x-gateway-secret": GATEWAY_SECRET },
      asSession,
      { authorization: `Bearer ${authKeyToken}` },
      { authorization: `Bearer ${deviceKeyToken}` },
      asSignup,
    ];
    const credentials: Record<string, string[]> = {
      apiKey: slicesOf(API_KEY),
      managingKey: slicesOf(managingKeyToken),
      agentSessionToken: slicesOf(sessionTokenSecret),
      cliHandOff: slicesOf(CLI_TOKEN),
      // Their secret parts, as the session token's above.
      authKey: slicesOf(authKeyToken.split("_").at(-1) ?? ""),
      deviceKey: slicesOf(deviceKeyToken.split("_").at(-1) ?? ""),
      signupKey: slicesOf(signup.key.split("_").at(-1) ?? ""),
      claimToken: slicesOf(signup.claimToken.split("_").at(-1) ?? ""),
      // The code as the agent shows it, and as it is typed without its dash.
      signupCode: [signup.code, signup.code.replace("-", "")],
    };

    const leaks: string[] = [];
    const failed: string[] = [];
    const answers = new Map<string, number[]>();
    const returned = new Map<string, Set<string>>();
    for (const path of [...paths].sort()) {
      const url =
        fill(
          path,
          path === "/v2/keys/:id"
            ? { id: managingKeyId }
            : path === "/v2/agent-sessions/:id"
              ? { id: sessionId }
              : {},
        ) + (QUERY_FOR[path] ?? "");
      const statuses: number[] = [];
      for (const headers of callers) {
        const res = await app.request(url, { headers });
        statuses.push(res.status);
        if (res.status >= 500) {
          failed.push(`${path} (${res.status})`);
        }
        // The answer's headers count too (a redirect's Location).
        const body = [await textOf(res), ...res.headers.values()].join("\n");
        const leak = leakIn(body);
        if (leak) leaks.push(`${path} (${res.status}) holds "${leak}"`);
        for (const [name, slices] of Object.entries(credentials)) {
          if (leakIn(body, slices) === null) continue;
          returned.set(path, (returned.get(path) ?? new Set()).add(name));
        }
      }
      answers.set(path, statuses);
    }

    expect(leaks).toEqual([]);
    // A route that throws was not checked either.
    expect(failed).toEqual([]);
    // Every GET answered 200 to some call, or is listed with its reason.
    expect(notReached(answers)).toEqual(Object.keys(NOT_REACHED).sort());
    // Exactly the listed GETs return a stored credential, and only that one.
    expect(
      Object.fromEntries(
        [...returned].map(([path, names]) => [path, [...names].sort()]),
      ),
    ).toEqual(
      Object.fromEntries(
        Object.entries(RETURNS_A_CREDENTIAL).map(([path, entry]) => [
          path,
          [...entry.returns].sort(),
        ]),
      ),
    );

    // The list and detail routes really carry the seeded rows.
    for (const [path, headers, id] of [
      ["/v1/secrets", asWorkspace, SECRET_WS],
      ["/v1/org/secrets", asOrganization, SECRET_ORG],
      [`/v1/org/policy/rules/${RULE_ORG}`, asOrganization, RULE_ORG],
      [`/v2/keys/${managingKeyId}`, asOrganization, managingKeyId],
      [`/v2/vaults/${WS}`, asOrganization, WS],
      [`/v2/vaults/${WS}/services`, asOrganization, SECRET_WS],
      [`/v2/vaults/${WS}/services`, asOrganization, CONN],
      [`/v2/vaults/${WS}/sources`, asOrganization, SOURCE],
      // The seeded organization settings, by their client id.
      ["/v2/org/apps/github", asOrganization, "wo-proof-org-client"],
      ["/v2/org/rules", asOrganization, RULE_ORG],
      [`/v2/org/rules/${RULE_ORG}`, asOrganization, RULE_ORG],
      [`/v2/services/${SECRET_WS}`, asOrganization, SECRET_WS],
      // The walk fills one id per path. A service is a key or an app, so the
      // app is read here, and every answer of this loop is scanned as well.
      [`/v2/services/${CONN}`, asOrganization, CONN],
      // This answer has no id in it: a GitHub tool name shows the app was read.
      [`/v2/services/${CONN}/permissions`, asOrganization, "list_repos"],
      // The seeded session, read as the walk does not: it reads the one it
      // started.
      [`/v2/agent-sessions/${SEEDED_SESSION}`, asOrganization, SEEDED_SESSION],
      // The seeded request, by the path it asked for.
      ["/v2/activity", asOrganization, "/things"],
      [`/v2/activity?vault=${WS}`, asOrganization, "/things"],
      // The seeded request, counted on its vault.
      ["/v2/usage", asOrganization, `{"vaultId":"${WS}","count":1}`],
      // The held request the stand-in gateway answers.
      ["/v2/approvals", asOrganization, HELD_REQUEST],
      [`/v2/approvals?vault=${WS}`, asOrganization, HELD_REQUEST],
      // A session's own reads carry its vault and the rows it was given.
      ["/v2/agent-sessions/me", asSession, WS],
      ["/v2/agent-sessions/me/gateway-ca", asSession, "BEGIN CERTIFICATE"],
      ["/v2/agent-sessions/me/services", asSession, SECRET_WS],
      ["/v2/agent-sessions/me/services", asSession, CONN],
      // Its own waiting call, listed and read alone.
      ["/v2/agent-sessions/me/approvals", asSession, HELD_REQUEST],
      [
        `/v2/agent-sessions/me/approvals/${HELD_REQUEST}`,
        asSession,
        HELD_REQUEST,
      ],
      [`/v2/agent-sessions/${sessionId}`, asOrganization, SECRET_WS],
      ["/v2/agent-sessions", asOrganization, sessionId],
      // The sign-up's own read carries the name it gave its machine.
      ["/v2/signups/me", asSignup, SIGNUP_NAME],
    ] satisfies [string, Record<string, string>, string][]) {
      const res = await app.request(path, { headers });
      expect(res.status, path).toBe(200);
      const body = [await res.text(), ...res.headers.values()].join("\n");
      expect(body, path).toContain(id);
      expect(leakIn(body), path).toBeNull();
      expect(leakIn(body, slicesOf(sessionTokenSecret)), path).toBeNull();
    }
    expect(gateway).toHaveBeenCalled();
    gateway.mockRestore();
  }, 120_000);

  it("a route that echoes the value is caught (negative control)", async () => {
    const { Hono: HonoCtor } = await import("hono");
    const echo = new HonoCtor();
    echo.get("/v1/echo", (c) => c.json({ value: VALUES.connectionToken }));
    const res = await echo.request("/v1/echo");
    expect(leakIn(await res.text())).not.toBeNull();
  });
});

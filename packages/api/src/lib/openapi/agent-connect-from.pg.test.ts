// No edition pin: it runs in both CI lanes. A stand-in access checker (any
// member may use any vault of their organization, but for the ones this
// suite denies) keeps one law in both. The real checker is private.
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
import { z } from "@hono/zod-openapi";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * `POST /v2/agents` from a place that already holds an agent's credential,
 * on REAL PostgreSQL, through the real HTTP stack. One place holds one
 * agent, on one vault, and the credential it sends decides which case:
 *
 * - none, or one that names no live agent of this organization: a new
 *   agent, 201;
 * - one of an agent on this vault: that agent, 200, nothing made and no
 *   credential in the answer;
 * - one of an agent on another vault: 409, and the vault's name only when
 *   the person behind the call can use that vault;
 * - the same with `replace`: that agent is disconnected and a new one made
 *   in one step, both or neither, one audit row each, the gateway told once.
 *
 * Another organization's credential is the first case exactly, and nothing
 * of that organization is in the answer.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();
const P = "accfproof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const USER = `${P}user`;
const OTHER = `${P}other`;
const VAULT = `${P}one`;
const VAULT2 = `${P}two`;
const VAULT3 = `${P}three`;
const OTHER_VAULT = `${P}theirs`;
/** Names that are no part of any id, so a leak of one is plain to see. */
const NAMES: Record<string, string> = {
  [VAULT]: "Alpha Room",
  [VAULT2]: "Beta Room",
  [VAULT3]: "Delta Room",
  [OTHER_VAULT]: "Gamma Room",
};
const HEADER = "OneCLI-Agent-Credential";
const GATEWAY = "http://127.0.0.1:59998";
// Built here, 40 characters: no key-shaped literal in the file.
const DOOR_SECRET = "pg-door-".repeat(5);

// Every line the API's logger writes, at every level.
const logLines = vi.hoisted((): string[] => []);
vi.mock("../logger", async () => {
  const { default: pino } = await import("pino");
  return {
    logger: pino(
      { level: "trace" },
      { write: (line: string) => void logLines.push(line) },
    ),
  };
});

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let credentials: typeof import("../credentials.js");
let changes: typeof import("../../services/agent-connect-service.js");

const denied = new Set<string>();
/** People the stand-in checker lets into any vault, member or not. */
const letIn = new Set<string>();
/** The build's limit on agents, as a switch: a stand-in for the real one. */
const limit = { reached: false };
/**
 * Holds calls at the agent-limit hook until `want` of them are there, then
 * lets them all go. A replace asks the hook after it read the held
 * credential and before its transaction, so this puts two replaces past
 * their read at the same instant.
 */
const barrier: { want: number; waiting: (() => void)[] } = {
  want: 0,
  waiting: [],
};
/** Every call the api made to another server. */
const outgoing: { url: string; body: string }[] = [];

interface CallOptions {
  /** A bearer credential. Unset: the session of the person. */
  bearer?: string;
  /** The credential the place already holds. */
  held?: string;
}

const call = async (
  method: string,
  path: string,
  body?: unknown,
  options: CallOptions = {},
) => {
  const res = await app.request(`/v2${path}`, {
    method,
    headers: {
      authorization: options.bearer
        ? `Bearer ${options.bearer}`
        : `Bearer s-${USER}`,
      ...(options.bearer ? {} : { "x-organization-id": ORG }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.held === undefined ? {} : { [HEADER]: options.held }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, text: await res.text() };
};

const agentShape = z.object({
  id: z.string(),
  name: z.string(),
  vaultId: z.string(),
  credential: z.string().optional(),
  gateway: z.object({ address: z.string(), scheme: z.string() }),
});
const errorShape = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.array(
      z.object({ field: z.string(), issue: z.string(), message: z.string() }),
    ),
  }),
});

const agentOf = (res: { status: number; text: string }, status: number) => {
  expect(res.status, res.text).toBe(status);
  return agentShape.parse(JSON.parse(res.text));
};

/** A new agent through the real call, with its credential. */
const connected = async (bearer: string, body: object = {}) => {
  const agent = agentOf(await call("POST", "/agents", body, { bearer }), 201);
  if (agent.credential === undefined) throw new Error("no credential");
  return { ...agent, credential: agent.credential };
};

const makeConnectToken = async (vault: string) => {
  const res = await call("POST", `/vaults/${vault}/connect-token`);
  expect(res.status, res.text).toBe(201);
  return z.object({ connectToken: z.string() }).parse(JSON.parse(res.text))
    .connectToken;
};

/** An agent of the other organization with a live credential. */
const foreignAgent = async () => {
  const link = await db.accessProfileVault.findFirstOrThrow({
    where: { vaultId: OTHER_VAULT, organizationId: OTHER_ORG },
    select: { profileId: true },
  });
  const agent = await db.agent.create({
    data: {
      workspaceId: OTHER_VAULT,
      name: "their-agent",
      identifier: `${P}their-agent`,
      runtime: "linux",
    },
  });
  await db.agentProfile.create({
    data: {
      agentId: agent.id,
      profileId: link.profileId,
      organizationId: OTHER_ORG,
    },
  });
  const made = credentials.makeCredential("agent");
  await db.agentCredential.create({
    data: {
      organizationId: OTHER_ORG,
      agentId: agent.id,
      tokenId: made.tokenId,
      secretHash: made.secretHash,
      createdVia: "session",
      createdBy: OTHER,
    },
  });
  return { id: agent.id, credential: made.token };
};

const agentsIn = (vault: string) =>
  db.agent.count({ where: { workspaceId: vault } });

const liveCredentials = (agentId: string) =>
  db.agentCredential.count({ where: { agentId, revokedAt: null } });

const auditRows = () =>
  db.auditLog.findMany({
    where: { organizationId: { in: [ORG, OTHER_ORG] }, service: "agent" },
    orderBy: { createdAt: "asc" },
    select: {
      action: true,
      organizationId: true,
      workspaceId: true,
      userId: true,
      actorKind: true,
      metadata: true,
    },
  });

const metadataOf = (row: { metadata: unknown }) =>
  z.record(z.string(), z.unknown()).parse(row.metadata);

describe.skipIf(!PROOF_URL)(
  "POST /v2/agents from a place that holds a credential (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.CREDENTIAL_PEPPER_SECRET =
        "pg-proof-credential-pepper-0123456789ab";
      process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
      // The gateway's door for the api, so a flush is one call by scope.
      process.env.GATEWAY_INTERNAL_URL = GATEWAY;
      process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          outgoing.push({
            url: String(input),
            body: typeof init?.body === "string" ? init.body : "",
          });
          return new Response(JSON.stringify({ invalidated: 1 }), {
            status: 200,
          });
        }),
      );
      ({ db } = await import("@onecli/db"));
      credentials = await import("../credentials.js");
      changes = await import("../../services/agent-connect-service.js");
      const { createApiApp } = await import("../../app.js");
      const { initSessionEnforcer } =
        await import("../../providers/session-enforcer.js");
      initSessionEnforcer(async () => null);
      const { initResourceHooks } = await import("../../providers/index.js");
      const { ServiceError } = await import("../../services/errors.js");
      initResourceHooks({
        beforeCreateAgent: async () => {
          if (limit.reached) {
            throw new ServiceError("FORBIDDEN", "Agent limit reached.");
          }
          if (barrier.want > 0) {
            const here = new Promise<void>((go) => barrier.waiting.push(go));
            if (barrier.waiting.length >= barrier.want) {
              barrier.want = 0;
              for (const go of barrier.waiting.splice(0)) go();
            }
            await here;
          }
        },
        beforeCreateSecret: async () => {},
        beforeCreateWorkspace: async () => {},
        workspaceLimit: async () => ({
          current: 0,
          limit: Infinity,
          plan: "none",
        }),
      });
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
            return [USER, OTHER].includes(user)
              ? { id: `${user}-auth`, email: `${user}@example.com` }
              : null;
          },
        },
        {
          hooks: {
            accessCheck: {
              roleOf: async (userId, organizationId) =>
                (await memberOf(userId, organizationId)) ? "owner" : null,
              canUseVault: async (userId, vault) =>
                letIn.has(userId) ||
                (!denied.has(vault.id) &&
                  (await memberOf(userId, vault.organizationId))),
              anotherOwnerOf: async () => null,
              seesOrgRules: async () => false,
            },
          },
        },
      );
    });

    const clean = async () => {
      const orgs = { in: [ORG, OTHER_ORG] };
      const vaults = (
        await db.workspace.findMany({
          where: { organizationId: orgs },
          select: { id: true },
        })
      ).map((w) => w.id);
      await db.auditLog.deleteMany({ where: { organizationId: orgs } });
      await db.auditLog.deleteMany({
        where: { userId: { in: [USER, OTHER] } },
      });
      await db.idempotencyKey.deleteMany({ where: { organizationId: orgs } });
      await db.managingKey.deleteMany({ where: { organizationId: orgs } });
      await db.policyRuleV2.deleteMany({
        where: {
          OR: [{ workspaceId: { in: vaults } }, { organizationId: orgs }],
        },
      });
      await db.agent.deleteMany({ where: { workspaceId: { in: vaults } } });
      await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
      await db.workspace.deleteMany({ where: { id: { in: vaults } } });
      await db.organizationMember.deleteMany({
        where: { organizationId: orgs },
      });
      await db.user.deleteMany({ where: { id: { in: [USER, OTHER] } } });
      await db.organization.deleteMany({ where: { id: orgs } });
    };

    beforeEach(async () => {
      denied.clear();
      letIn.clear();
      limit.reached = false;
      barrier.want = 0;
      barrier.waiting.length = 0;
      logLines.length = 0;
      await clean();
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      for (const [org, user, vaults] of [
        [ORG, USER, [VAULT, VAULT2, VAULT3]],
        [OTHER_ORG, OTHER, [OTHER_VAULT]],
      ] as const) {
        await db.organization.create({
          data: { id: org, name: org, slug: `${org}-slug` },
        });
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
        for (const vault of vaults) {
          await db.workspace.create({
            data: {
              id: vault,
              name: NAMES[vault],
              organizationId: org,
              accessProfile: vaultAccessProfileCreate(org),
            },
          });
        }
      }
      outgoing.length = 0;
    });

    afterAll(async () => {
      if (db) await clean();
      const { initResourceHooks } = await import("../../providers/index.js");
      initResourceHooks(null);
      vi.unstubAllGlobals();
      delete process.env.GATEWAY_INTERNAL_URL;
      delete process.env.GATEWAY_INTERNAL_SECRET;
      await db?.$disconnect();
    });

    /** A place connected to the first vault, and the second vault's token. */
    const placeOnFirstVault = async () => {
      const first = await makeConnectToken(VAULT);
      const second = await makeConnectToken(VAULT2);
      const held = await connected(first, { name: "the-place" });
      await db.auditLog.deleteMany({ where: { organizationId: ORG } });
      outgoing.length = 0;
      return { first, second, held };
    };

    describe("a new agent", () => {
      it("with no credential held: 201, with where the gateway is", async () => {
        const token = await makeConnectToken(VAULT);
        const agent = agentOf(
          await call("POST", "/agents", {}, { bearer: token }),
          201,
        );
        expect(agent.vaultId).toBe(VAULT);
        expect(agent.credential).toMatch(/^oc_agent_/);
        expect(agent.gateway.scheme).toBe("http");
        // host:port, and no scheme in it.
        expect(agent.gateway.address).toMatch(/^[^/:]+:\d+$/);
      });

      it("with a credential that names no live agent: each is ignored the same way", async () => {
        const { first, second, held } = await placeOnFirstVault();
        const expired = await connected(first);
        await db.agentCredential.updateMany({
          where: { agentId: expired.id },
          data: { expiresAt: new Date(Date.now() - 1_000) },
        });
        const stopped = await connected(first);
        await db.agentCredential.updateMany({
          where: { agentId: stopped.id },
          data: { revokedAt: new Date() },
        });
        const unknown = credentials.makeCredential("agent").token;
        const parts = held.credential.split("_");
        const wrongSecret = `oc_agent_${parts[2] ?? ""}_${unknown.split("_")[3] ?? ""}`;
        const ignored = {
          expired: expired.credential,
          stopped: stopped.credential,
          unknown,
          "the right id with another secret": wrongSecret,
          "a managing key": credentials.makeCredential("key").token,
          "the connect token itself": first,
          "not a credential": "hello",
          empty: "",
        };
        // Making the agents above told the gateway nothing, and making a
        // connect token does: start the count here.
        outgoing.length = 0;
        for (const [name, value] of Object.entries(ignored)) {
          const before = await agentsIn(VAULT2);
          // Sent to the other vault with replace: were any of these taken
          // for a held agent, something would be disconnected or refused.
          const res = await call(
            "POST",
            "/agents",
            { replace: true },
            { bearer: second, held: value },
          );
          expect(res.status, name).toBe(201);
          expect(await agentsIn(VAULT2), name).toBe(before + 1);
        }
        // Nothing on the first vault was touched.
        expect(await liveCredentials(held.id)).toBe(1);
        expect(outgoing).toEqual([]);
      });

      it("replace with no credential held is a plain new agent", async () => {
        const token = await makeConnectToken(VAULT);
        // Making a connect token tells the gateway: count from here.
        outgoing.length = 0;
        const res = await call(
          "POST",
          "/agents",
          { replace: true },
          { bearer: token },
        );
        expect(res.status).toBe(201);
        expect(outgoing).toEqual([]);
      });
    });

    describe("where the agent is told to send its calls", () => {
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it("http and the plain address by default", async () => {
        vi.stubEnv("ONECLI_AGENT_PROXY_ADDRESS", "gw.example.test:10255");
        const token = await makeConnectToken(VAULT);
        const agent = agentOf(
          await call("POST", "/agents", {}, { bearer: token }),
          201,
        );
        expect(agent.gateway).toEqual({
          address: "gw.example.test:10255",
          scheme: "http",
        });
      });

      it("https and the TLS address, on a new agent and on a held one", async () => {
        vi.stubEnv("ONECLI_AGENT_PROXY_ADDRESS", "gw.example.test:10255");
        vi.stubEnv("ONECLI_AGENT_PROXY_SCHEME", "https");
        vi.stubEnv("ONECLI_AGENT_PROXY_TLS_ADDRESS", "gw.example.test:443");
        const token = await makeConnectToken(VAULT);
        const agent = agentOf(
          await call("POST", "/agents", {}, { bearer: token }),
          201,
        );
        expect(agent.gateway).toEqual({
          address: "gw.example.test:443",
          scheme: "https",
        });
        const { first, held } = await placeOnFirstVault();
        const again = agentOf(
          await call(
            "POST",
            "/agents",
            {},
            { bearer: first, held: held.credential },
          ),
          200,
        );
        expect(again.gateway).toEqual({
          address: "gw.example.test:443",
          scheme: "https",
        });
      });
    });

    describe("a credential of an agent on this vault", () => {
      it("answers 200 with that agent, makes nothing and shows no credential", async () => {
        const { first, held } = await placeOnFirstVault();
        for (const body of [{}, { replace: true }, { name: "another-name" }]) {
          const res = await call("POST", "/agents", body, {
            bearer: first,
            held: held.credential,
          });
          const agent = agentOf(res, 200);
          expect(agent.id).toBe(held.id);
          expect(agent.name).toBe("the-place");
          expect(agent.vaultId).toBe(VAULT);
          expect(agent.credential).toBeUndefined();
          expect(res.text).not.toContain("oc_agent_");
          expect(agent.gateway.scheme).toBe("http");
        }
        expect(await agentsIn(VAULT)).toBe(1);
        expect(await liveCredentials(held.id)).toBe(1);
        expect(await auditRows()).toEqual([]);
        expect(outgoing).toEqual([]);
      });
    });

    describe("a credential of an agent on another vault", () => {
      it("is refused with 409 and the vault's name, and nothing changes", async () => {
        const { second, held } = await placeOnFirstVault();
        const res = await call(
          "POST",
          "/agents",
          {},
          { bearer: second, held: held.credential },
        );
        expect(res.status).toBe(409);
        const { error } = errorShape.parse(JSON.parse(res.text));
        expect(error.code).toBe("conflict");
        expect(error.details).toEqual([
          {
            field: HEADER,
            issue: "agent_on_other_vault",
            message:
              "This agent is connected to Alpha Room. Send replace: true to move it to this vault.",
          },
        ]);
        expect(res.text).not.toContain("oc_agent_");
        expect(await agentsIn(VAULT)).toBe(1);
        expect(await agentsIn(VAULT2)).toBe(0);
        expect(await liveCredentials(held.id)).toBe(1);
        expect(await auditRows()).toEqual([]);
        expect(outgoing).toEqual([]);
      });

      it("names no vault when the token's maker cannot use it, is suspended, or is gone", async () => {
        const { second, held } = await placeOnFirstVault();
        const refused = async () => {
          const res = await call(
            "POST",
            "/agents",
            {},
            { bearer: second, held: held.credential },
          );
          expect(res.status).toBe(409);
          expect(res.text).not.toContain("Alpha");
          expect(res.text).not.toContain(VAULT);
          return errorShape.parse(JSON.parse(res.text)).error.details[0]
            ?.message;
        };
        const hidden =
          "This agent is connected to another vault. Send replace: true to move it to this vault.";

        denied.add(VAULT);
        expect(await refused()).toBe(hidden);
        denied.clear();

        // Suspended, with an access check that would still say yes (a
        // build with no roles says yes to everyone): the maker being a
        // member is checked by itself.
        letIn.add(USER);
        await db.organizationMember.updateMany({
          where: { organizationId: ORG, userId: USER },
          data: { status: "suspended" },
        });
        expect(await refused()).toBe(hidden);
        await db.organizationMember.updateMany({
          where: { organizationId: ORG, userId: USER },
          data: { status: "active" },
        });
        letIn.clear();

        await db.connectToken.updateMany({
          where: { vaultId: VAULT2 },
          data: { createdByUserId: null },
        });
        expect(await refused()).toBe(hidden);
      });

      it("with replace: disconnects it and makes a new agent here, one audit row each, the gateway told once", async () => {
        const { second, held } = await placeOnFirstVault();
        const rule = await db.policyRuleV2.create({
          data: {
            scope: "workspace",
            workspaceId: VAULT,
            name: `${P}rule`,
            source: "grant",
            status: "published",
            priority: 1,
            action: "allow",
            identities: { create: [{ agentId: held.id }] },
          },
          select: { id: true },
        });
        const res = await call(
          "POST",
          "/agents",
          { replace: true },
          { bearer: second, held: held.credential },
        );
        const agent = agentOf(res, 201);
        // A new agent: new id, new name, new credential, on the new vault.
        expect(agent.id).not.toBe(held.id);
        expect(agent.name).not.toBe(held.name);
        expect(agent.vaultId).toBe(VAULT2);
        expect(agent.credential).toMatch(/^oc_agent_/);
        expect(agent.credential).not.toBe(held.credential);
        expect(res.text).not.toContain(held.credential);

        // The old one is gone, with its credential and its rule.
        expect(await db.agent.count({ where: { id: held.id } })).toBe(0);
        expect(
          await db.agentCredential.count({ where: { agentId: held.id } }),
        ).toBe(0);
        expect(await db.policyRuleV2.count({ where: { id: rule.id } })).toBe(0);
        expect(await agentsIn(VAULT2)).toBe(1);
        expect(await liveCredentials(agent.id)).toBe(1);

        const rows = await auditRows();
        expect(
          rows.map((r) => [r.action, r.workspaceId, r.userId, r.actorKind]),
        ).toEqual([
          ["delete", VAULT, USER, "service"],
          ["create", VAULT2, USER, "service"],
        ]);
        expect(metadataOf(rows[0] ?? { metadata: {} })).toEqual({
          agentId: held.id,
          name: "the-place",
          vaultId: VAULT,
          replacedOnVaultId: VAULT2,
          via: "connect",
        });
        expect(metadataOf(rows[1] ?? { metadata: {} }).agentId).toBe(agent.id);

        // One call, to the door for the api, naming the vault it left.
        expect(outgoing).toHaveLength(1);
        expect(outgoing[0]?.url).toBe(`${GATEWAY}/internal/cache/invalidate`);
        expect(JSON.parse(outgoing[0]?.body ?? "null")).toEqual({
          workspaceIds: [VAULT],
        });

        // The old credential names no agent now: a second run is a plain
        // new agent, and replaces nothing.
        const again = await call(
          "POST",
          "/agents",
          { replace: true },
          { bearer: second, held: held.credential },
        );
        expect(again.status).toBe(201);
        expect(outgoing).toHaveLength(1);
      });

      it("replace drops an org rule naming only the old agent and flushes the org", async () => {
        const { second, held } = await placeOnFirstVault();
        // No route writes such a rule today: older rows hold them.
        const rule = await db.policyRuleV2.create({
          data: {
            scope: "organization",
            organizationId: ORG,
            name: `${P}only-held`,
            source: "custom",
            status: "published",
            generation: 1,
            priority: 0,
            action: "allow",
            identities: { create: [{ agentId: held.id }] },
            targets: {
              create: [{ kind: "network", hostPattern: "agcf.example.test" }],
            },
          },
          select: { id: true },
        });
        outgoing.length = 0;
        const res = await call(
          "POST",
          "/agents",
          { replace: true },
          { bearer: second, held: held.credential },
        );
        agentOf(res, 201);
        // Left behind, the rule would name no one and be for every agent.
        expect(await db.policyRuleV2.count({ where: { id: rule.id } })).toBe(0);
        // The vault it left, then the whole organization.
        expect(outgoing.map((o): unknown => JSON.parse(o.body))).toEqual([
          { workspaceIds: [VAULT] },
          { organizationId: ORG },
        ]);
      });

      it("the replace is undone whole when the new agent cannot be made", async () => {
        const { first, second, held } = await placeOnFirstVault();
        const rule = await db.policyRuleV2.create({
          data: {
            scope: "workspace",
            workspaceId: VAULT,
            name: `${P}rule`,
            source: "grant",
            status: "published",
            priority: 1,
            action: "allow",
            identities: { create: [{ agentId: held.id }] },
          },
          select: { id: true },
        });
        // The name is taken on the new vault: the create is refused after
        // the disconnect ran in the same transaction.
        await connected(second, { name: "taken" });
        await db.auditLog.deleteMany({ where: { organizationId: ORG } });

        const res = await call(
          "POST",
          "/agents",
          { replace: true, name: "taken" },
          { bearer: second, held: held.credential },
        );
        expect(res.status).toBe(409);
        expect(await db.agent.count({ where: { id: held.id } })).toBe(1);
        expect(await liveCredentials(held.id)).toBe(1);
        expect(await db.policyRuleV2.count({ where: { id: rule.id } })).toBe(1);
        expect(await agentsIn(VAULT2)).toBe(1);
        expect(await auditRows()).toEqual([]);
        expect(outgoing).toEqual([]);

        // The place is still what it was: the same call on its own vault.
        const still = await call(
          "POST",
          "/agents",
          {},
          { bearer: first, held: held.credential },
        );
        expect(agentOf(still, 200).id).toBe(held.id);
      });

      it("the replace is undone whole when the connect token was turned off meanwhile", async () => {
        const { held } = await placeOnFirstVault();
        const row = await db.connectToken.findFirstOrThrow({
          where: { vaultId: VAULT2, revokedAt: null },
        });
        await db.connectToken.update({
          where: { id: row.id },
          data: { revokedAt: new Date() },
        });
        const result = await changes.connectAgentFrom({
          input: {
            organizationId: ORG,
            vaultId: VAULT2,
            runtime: "linux",
            creator: {
              kind: "connect",
              token: {
                id: row.id,
                tokenId: row.tokenId,
                organizationId: row.organizationId,
                vaultId: row.vaultId,
                createdByUserId: row.createdByUserId,
                singleUse: row.singleUse,
                agentName: row.agentName,
                provider: row.provider,
              },
            },
          },
          heldCredential: held.credential,
          replace: true,
        });
        expect(result).toEqual({ kind: "token_stopped" });
        expect(await db.agent.count({ where: { id: held.id } })).toBe(1);
        expect(await liveCredentials(held.id)).toBe(1);
        expect(await agentsIn(VAULT2)).toBe(0);
        expect(await auditRows()).toEqual([]);
        expect(outgoing).toEqual([]);
      });

      it("the build's limit on agents is asked before a replace, and nothing is disconnected", async () => {
        const { second, held } = await placeOnFirstVault();
        limit.reached = true;
        const res = await call(
          "POST",
          "/agents",
          { replace: true },
          { bearer: second, held: held.credential },
        );
        expect(res.status).toBe(403);
        expect(await liveCredentials(held.id)).toBe(1);
        expect(await agentsIn(VAULT2)).toBe(0);
        expect(outgoing).toEqual([]);
      });

      it("two replaces of one credential at one instant make one agent, never two", async () => {
        const { second, held } = await placeOnFirstVault();
        const third = await makeConnectToken(VAULT3);
        await db.auditLog.deleteMany({ where: { organizationId: ORG } });
        outgoing.length = 0;

        // Both calls read the credential, and only then does either go on.
        barrier.want = 2;
        const answers = await Promise.all(
          [second, third].map((bearer) =>
            call(
              "POST",
              "/agents",
              { replace: true },
              { bearer, held: held.credential },
            ),
          ),
        );
        // One made its agent. The other found the agent gone and was
        // refused: it made nothing.
        expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
        expect((await agentsIn(VAULT2)) + (await agentsIn(VAULT3))).toBe(1);
        expect(await db.agent.count({ where: { id: held.id } })).toBe(0);

        const rows = await auditRows();
        expect(rows.map((r) => r.action).sort()).toEqual(["create", "delete"]);
        expect(outgoing).toHaveLength(1);
        for (const refused of answers.filter((a) => a.status === 409)) {
          expect(errorShape.parse(JSON.parse(refused.text)).error.code).toBe(
            "conflict",
          );
          expect(refused.text).not.toContain("oc_agent_");
        }
      });

      it("a replace is refused when its agent was disconnected since the credential was read", async () => {
        const { held } = await placeOnFirstVault();
        const row = await db.connectToken.findFirstOrThrow({
          where: { vaultId: VAULT2, revokedAt: null },
        });
        const read = await changes.findHeldAgent(ORG, held.credential);
        if (!read) throw new Error("the credential names no agent");
        // Another call disconnects it now.
        await db.$transaction((tx) =>
          changes.disconnectAgentInTx(tx, ORG, held.id),
        );
        await expect(
          changes.replaceHeldAgent(
            {
              input: {
                organizationId: ORG,
                vaultId: VAULT2,
                runtime: "linux",
                creator: {
                  kind: "connect",
                  token: {
                    id: row.id,
                    tokenId: row.tokenId,
                    organizationId: row.organizationId,
                    vaultId: row.vaultId,
                    createdByUserId: row.createdByUserId,
                    singleUse: row.singleUse,
                    agentName: row.agentName,
                    provider: row.provider,
                  },
                },
              },
              heldCredential: held.credential,
              replace: true,
            },
            read,
            new Date(),
          ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await agentsIn(VAULT2)).toBe(0);
        expect(await auditRows()).toEqual([]);
        expect(outgoing).toEqual([]);
      });

      it("a replace is refused when its agent was moved to another vault since the credential was read", async () => {
        const { held } = await placeOnFirstVault();
        const row = await db.connectToken.findFirstOrThrow({
          where: { vaultId: VAULT2, revokedAt: null },
        });
        const read = await changes.findHeldAgent(ORG, held.credential);
        if (!read) throw new Error("the credential names no agent");
        // Another call moves it now.
        await db.agent.update({
          where: { id: held.id },
          data: { workspaceId: VAULT3 },
        });
        await expect(
          changes.replaceHeldAgent(
            {
              input: {
                organizationId: ORG,
                vaultId: VAULT2,
                runtime: "linux",
                creator: {
                  kind: "connect",
                  token: {
                    id: row.id,
                    tokenId: row.tokenId,
                    organizationId: row.organizationId,
                    vaultId: row.vaultId,
                    createdByUserId: row.createdByUserId,
                    singleUse: row.singleUse,
                    agentName: row.agentName,
                    provider: row.provider,
                  },
                },
              },
              heldCredential: held.credential,
              replace: true,
            },
            read,
            new Date(),
          ),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        // The agent is where it was moved to, and nothing was made.
        expect(await agentsIn(VAULT3)).toBe(1);
        expect(await agentsIn(VAULT2)).toBe(0);
        expect(await auditRows()).toEqual([]);
        expect(outgoing).toEqual([]);
      });
    });

    describe("another organization's credential", () => {
      it("is a plain new agent, as an unknown credential is, and nothing of that organization shows", async () => {
        const theirs = await foreignAgent();
        const token = await makeConnectToken(VAULT);
        const unknown = credentials.makeCredential("agent").token;
        // Making a connect token tells the gateway: count from here.
        outgoing.length = 0;
        for (const body of [{}, { replace: true }]) {
          const foreign = await call("POST", "/agents", body, {
            bearer: token,
            held: theirs.credential,
          });
          const plain = await call("POST", "/agents", body, {
            bearer: token,
            held: unknown,
          });
          const a = agentOf(foreign, 201);
          agentOf(plain, 201);
          expect(a.vaultId).toBe(VAULT);
          // The two answers have the same keys.
          const keys = (text: string) =>
            Object.keys(
              z.record(z.string(), z.unknown()).parse(JSON.parse(text)),
            ).sort();
          expect(keys(foreign.text)).toEqual(keys(plain.text));
          for (const leak of [
            "Gamma",
            OTHER_VAULT,
            OTHER_ORG,
            theirs.id,
            "their-agent",
            theirs.credential,
          ]) {
            expect(foreign.text).not.toContain(leak);
          }
        }
        // Their agent is untouched, and no row was written in their name.
        expect(await db.agent.count({ where: { id: theirs.id } })).toBe(1);
        expect(await liveCredentials(theirs.id)).toBe(1);
        const rows = await auditRows();
        expect(rows.every((r) => r.organizationId === ORG)).toBe(true);
        expect(rows.every((r) => r.action === "create")).toBe(true);
        expect(outgoing).toEqual([]);
      });

      it("the lookup itself is fenced by the organization", async () => {
        const theirs = await foreignAgent();
        expect(await changes.findHeldAgent(ORG, theirs.credential)).toBeNull();
        expect(
          (await changes.findHeldAgent(OTHER_ORG, theirs.credential))?.id,
        ).toBe(theirs.id);
      });
    });

    describe("a person calling", () => {
      it("follows the same rule: 200 on the same vault, 409 on another, replace with the person on both audit rows", async () => {
        const first = await makeConnectToken(VAULT);
        const held = await connected(first, { name: "the-place" });
        await db.auditLog.deleteMany({ where: { organizationId: ORG } });
        outgoing.length = 0;

        const same = await call(
          "POST",
          "/agents",
          { vaultId: VAULT },
          { held: held.credential },
        );
        expect(agentOf(same, 200).id).toBe(held.id);
        expect(same.text).not.toContain("oc_agent_");

        const other = await call(
          "POST",
          "/agents",
          { vaultId: VAULT2 },
          { held: held.credential },
        );
        expect(other.status).toBe(409);
        expect(
          errorShape.parse(JSON.parse(other.text)).error.details[0]?.message,
        ).toContain("Alpha Room");

        // A person who cannot use the vault the agent is on learns no name.
        denied.add(VAULT);
        const hidden = await call(
          "POST",
          "/agents",
          { vaultId: VAULT2 },
          { held: held.credential },
        );
        expect(hidden.status).toBe(409);
        expect(hidden.text).not.toContain("Alpha");
        denied.clear();
        expect(await auditRows()).toEqual([]);

        const replaced = await call(
          "POST",
          "/agents",
          { vaultId: VAULT2, replace: true },
          { held: held.credential },
        );
        expect(agentOf(replaced, 201).vaultId).toBe(VAULT2);
        expect(await db.agent.count({ where: { id: held.id } })).toBe(0);
        expect(
          (await auditRows()).map((r) => [
            r.action,
            r.workspaceId,
            r.userId,
            r.actorKind,
          ]),
        ).toEqual([
          ["delete", VAULT, USER, "user"],
          ["create", VAULT2, USER, "user"],
        ]);
        expect(outgoing).toHaveLength(1);
      });
    });

    it("no log line and no audit row carries a credential, held or new", async () => {
      const { second, held } = await placeOnFirstVault();
      logLines.length = 0;
      const refused = await call(
        "POST",
        "/agents",
        {},
        { bearer: second, held: held.credential },
      );
      expect(refused.status).toBe(409);
      const made = agentOf(
        await call(
          "POST",
          "/agents",
          { replace: true },
          { bearer: second, held: held.credential },
        ),
        201,
      );
      const secrets = [held.credential, made.credential ?? "", second].flatMap(
        (token) => [token, token.split("_")[3] ?? ""],
      );
      expect(secrets.every((s) => s.length >= 43)).toBe(true);
      const rows = JSON.stringify(await auditRows());
      for (const text of [
        logLines.join("\n"),
        rows,
        JSON.stringify(outgoing),
      ]) {
        for (const secret of secrets) expect(text).not.toContain(secret);
      }
    });
  },
);

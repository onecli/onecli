// No edition pin: it runs in both CI lanes. A stand-in access checker (any
// member may use any vault of their organization, but for the ones this
// suite denies) keeps one law in both. The real checker is private.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  proofDatabaseUrl,
  waitForLockWaiters,
} from "../../testing/pg-proof.js";

/**
 * `PATCH` and `DELETE /v2/agents/{id}` on REAL PostgreSQL, through the real
 * HTTP stack: a person renames or disconnects an agent on a vault they can
 * use, and nothing else.
 *
 * - Another organization's agent, and an id that names none, are the same
 *   404 and change nothing.
 * - An agent on a vault the person cannot use is 403 and changes nothing.
 * - A rename follows the create's name rule and leaves one audit row.
 * - A disconnect takes the agent, its credential and its rows in the policy
 *   in one step, leaves one audit row, and tells the gateway once, by the
 *   vault and through the door for the api.
 * - A rule of the organization that named only the agent goes with it, and
 *   then the whole organization is flushed too.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();
const P = "agchproof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const USER = `${P}user`;
const OTHER = `${P}other`;
const VAULT = `${P}v`;
const VAULT2 = `${P}v2`;
const OTHER_VAULT = `${P}ov`;
const GATEWAY = "http://127.0.0.1:59999";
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
/**
 * Runs once, inside the stand-in access check: after the caller's vault was
 * read and before the change's transaction opens.
 */
let duringCheck: (() => Promise<void>) | null = null;

/** Every call the api made to another server. */
const outgoing: {
  url: string;
  headers: Record<string, string>;
  body: string;
}[] = [];

interface CallOptions {
  /** A bearer credential. Unset: the session of `user`. */
  bearer?: string;
  user?: string;
  org?: string;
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
        : `Bearer s-${options.user ?? USER}`,
      ...(options.bearer ? {} : { "x-organization-id": options.org ?? ORG }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, text: await res.text() };
};

const errorOf = (text: string): { code: string; message: string } => {
  const body: unknown = JSON.parse(text);
  if (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof body.error === "object" &&
    body.error !== null &&
    "code" in body.error &&
    typeof body.error.code === "string" &&
    "message" in body.error &&
    typeof body.error.message === "string"
  ) {
    return { code: body.error.code, message: body.error.message };
  }
  throw new Error("not an error body");
};

const nameOf = (text: string): string => {
  const body: unknown = JSON.parse(text);
  if (
    typeof body === "object" &&
    body !== null &&
    "name" in body &&
    typeof body.name === "string"
  ) {
    return body.name;
  }
  throw new Error("no name in the answer");
};

/** A connected agent with a live credential, as the connect call makes it. */
const connect = async (vault: string, org: string, name: string) => {
  const link = await db.accessProfileVault.findFirstOrThrow({
    where: { vaultId: vault, organizationId: org },
    select: { profileId: true },
  });
  const agent = await db.agent.create({
    data: {
      workspaceId: vault,
      name,
      identifier: `${P}${vault}-${name}`
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, ""),
      runtime: "linux",
    },
  });
  await db.agentProfile.create({
    data: { agentId: agent.id, profileId: link.profileId, organizationId: org },
  });
  const made = credentials.makeCredential("agent");
  await db.agentCredential.create({
    data: {
      organizationId: org,
      agentId: agent.id,
      tokenId: made.tokenId,
      secretHash: made.secretHash,
      createdVia: "session",
      createdBy: USER,
    },
  });
  return { id: agent.id, credential: made.token, tokenId: made.tokenId };
};

/** One of the agent's own rules in its vault's policy. */
const giveRule = async (vault: string, agentId: string) =>
  db.policyRuleV2.create({
    data: {
      scope: "workspace",
      workspaceId: vault,
      name: `${P}rule-${agentId}`,
      source: "grant",
      status: "published",
      priority: 1,
      action: "allow",
      identities: { create: [{ agentId }] },
    },
    select: { id: true },
  });

/**
 * A rule of the organization naming these agents, in the draft and in a
 * published generation. No route writes one today: older rows hold them,
 * so it is written straight into the table.
 */
const giveOrganizationRule = async (name: string, agentIds: string[]) => {
  for (const copy of [
    { status: "draft", generation: 0 },
    { status: "published", generation: 1 },
  ]) {
    await db.policyRuleV2.create({
      data: {
        scope: "organization",
        organizationId: ORG,
        ...copy,
        name,
        source: "custom",
        priority: 0,
        action: "allow",
        identities: { create: agentIds.map((agentId) => ({ agentId })) },
        targets: {
          create: [{ kind: "network", hostPattern: "agch.example.test" }],
        },
      },
    });
  }
};

const organizationRules = (name: string) =>
  db.policyRuleV2.findMany({
    where: { organizationId: ORG, name },
    select: { identities: { select: { agentId: true } } },
  });

const auditRows = (org: string) =>
  db.auditLog.findMany({
    where: { organizationId: org, service: "agent" },
    orderBy: { createdAt: "asc" },
    select: {
      action: true,
      status: true,
      source: true,
      userId: true,
      workspaceId: true,
      actorKind: true,
      metadata: true,
    },
  });

const makeKey = async (permissions: string[]) => {
  const made = credentials.makeCredential("key");
  await db.managingKey.create({
    data: {
      organizationId: ORG,
      userId: USER,
      tokenId: made.tokenId,
      secretHash: made.secretHash,
      name: `${P}key-${permissions.join("-")}`,
      permissions,
      createdVia: "dashboard",
    },
  });
  return made.token;
};

describe.skipIf(!PROOF_URL)(
  "PATCH and DELETE /v2/agents/{id} (real PostgreSQL)",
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
            headers: Object.fromEntries(new Headers(init?.headers).entries()),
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
              canUseVault: async (userId, vault) => {
                const hook = duringCheck;
                duringCheck = null;
                await hook?.();
                return (
                  letIn.has(userId) ||
                  (!denied.has(vault.id) &&
                    (await memberOf(userId, vault.organizationId)))
                );
              },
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
      duringCheck = null;
      logLines.length = 0;
      outgoing.length = 0;
      await clean();
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      for (const [org, user, vaults] of [
        [ORG, USER, [VAULT, VAULT2]],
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
              name: vault,
              organizationId: org,
              accessProfile: vaultAccessProfileCreate(org),
            },
          });
        }
      }
    });

    afterAll(async () => {
      if (db) await clean();
      vi.unstubAllGlobals();
      delete process.env.GATEWAY_INTERNAL_URL;
      delete process.env.GATEWAY_INTERNAL_SECRET;
      await db?.$disconnect();
    });

    describe("renaming", () => {
      it("renames an agent on a vault the person can use, and leaves one audit row", async () => {
        const agent = await connect(VAULT, ORG, "first");
        const res = await call("PATCH", `/agents/${agent.id}`, {
          name: "  second  ",
        });
        expect(res.status).toBe(200);
        // Trimmed, as on the create.
        expect(nameOf(res.text)).toBe("second");
        expect(res.text).not.toContain(agent.credential);
        expect(
          (await db.agent.findUniqueOrThrow({ where: { id: agent.id } })).name,
        ).toBe("second");
        expect(await auditRows(ORG)).toEqual([
          {
            action: "update",
            status: "success",
            source: "api",
            userId: USER,
            workspaceId: VAULT,
            actorKind: "user",
            metadata: {
              agentId: agent.id,
              name: "second",
              previousName: "first",
              vaultId: VAULT,
            },
          },
        ]);
        // A name changes nothing the gateway does: it is not told.
        expect(outgoing).toEqual([]);
        // The credential still checks out: a rename is not a disconnect.
        expect(
          await db.agentCredential.count({
            where: { agentId: agent.id, revokedAt: null },
          }),
        ).toBe(1);
      });

      it("refuses a name a live agent on the vault holds, and changes nothing", async () => {
        const agent = await connect(VAULT, ORG, "first");
        await connect(VAULT, ORG, "taken");
        const res = await call("PATCH", `/agents/${agent.id}`, {
          name: "taken",
        });
        expect(res.status).toBe(409);
        expect(errorOf(res.text).code).toBe("conflict");
        expect(
          (await db.agent.findUniqueOrThrow({ where: { id: agent.id } })).name,
        ).toBe("first");
        expect(await auditRows(ORG)).toEqual([]);
      });

      it("takes a name held on another vault, and its own name with no audit row", async () => {
        const agent = await connect(VAULT, ORG, "first");
        await connect(VAULT2, ORG, "elsewhere");
        const same = await call("PATCH", `/agents/${agent.id}`, {
          name: "first",
        });
        expect(same.status).toBe(200);
        expect(await auditRows(ORG)).toEqual([]);
        const other = await call("PATCH", `/agents/${agent.id}`, {
          name: "elsewhere",
        });
        expect(other.status).toBe(200);
        expect(nameOf(other.text)).toBe("elsewhere");
      });

      it("takes the name of a disconnected agent", async () => {
        const agent = await connect(VAULT, ORG, "first");
        const gone = await connect(VAULT, ORG, "freed");
        expect((await call("DELETE", `/agents/${gone.id}`)).status).toBe(204);
        const res = await call("PATCH", `/agents/${agent.id}`, {
          name: "freed",
        });
        expect(res.status).toBe(200);
        expect(nameOf(res.text)).toBe("freed");
      });

      it("answers 404 for another organization's agent and for no agent, the same, and changes nothing", async () => {
        const foreign = await connect(OTHER_VAULT, OTHER_ORG, "theirs");
        const res = await call("PATCH", `/agents/${foreign.id}`, {
          name: "mine-now",
        });
        const none = await call("PATCH", "/agents/no-such-agent", {
          name: "mine-now",
        });
        expect(res.status).toBe(404);
        expect(none.status).toBe(404);
        expect(errorOf(res.text)).toEqual(errorOf(none.text));
        expect(
          (await db.agent.findUniqueOrThrow({ where: { id: foreign.id } }))
            .name,
        ).toBe("theirs");
        expect(await auditRows(ORG)).toEqual([]);
        expect(await auditRows(OTHER_ORG)).toEqual([]);
      });

      it("answers 403 for an agent on a vault the person cannot use, and changes nothing", async () => {
        const agent = await connect(VAULT2, ORG, "first");
        denied.add(VAULT2);
        const res = await call("PATCH", `/agents/${agent.id}`, {
          name: "second",
        });
        expect(res.status).toBe(403);
        expect(
          (await db.agent.findUniqueOrThrow({ where: { id: agent.id } })).name,
        ).toBe("first");
        expect(await auditRows(ORG)).toEqual([]);
      });

      it("takes a name and nothing else", async () => {
        const agent = await connect(VAULT, ORG, "first");
        for (const body of [
          { name: "second", vaultId: VAULT2 },
          { name: "second", runtime: "docker" },
          { name: "" },
          { name: "a".repeat(65) },
          { name: "line\nbreak" },
          {},
        ]) {
          const res = await call("PATCH", `/agents/${agent.id}`, body);
          expect(res.status, JSON.stringify(body)).toBe(422);
        }
        const row = await db.agent.findUniqueOrThrow({
          where: { id: agent.id },
        });
        expect([row.name, row.workspaceId, row.runtime]).toEqual([
          "first",
          VAULT,
          "linux",
        ]);
      });

      it("an agent moved to a vault the person cannot use, after the check, is not renamed", async () => {
        const agent = await connect(VAULT, ORG, "first");
        denied.add(VAULT2);
        duringCheck = async () => {
          await db.agent.update({
            where: { id: agent.id },
            data: { workspaceId: VAULT2 },
          });
        };
        await expect(
          changes.renameAgent(
            {
              userId: USER,
              userEmail: `${USER}@example.com`,
              organizationId: ORG,
              scope: "session",
            },
            agent.id,
            "second",
          ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(duringCheck).toBeNull();
        const row = await db.agent.findUniqueOrThrow({
          where: { id: agent.id },
        });
        expect(row).toMatchObject({ name: "first", workspaceId: VAULT2 });
        expect(await auditRows(ORG)).toEqual([]);
      });

      it("keeps the old name when its audit row cannot be written", async () => {
        const agent = await connect(VAULT, ORG, "first");
        // Let in by the access check, but no member of the organization:
        // only the audit writer refuses, so the new name is undone.
        letIn.add(OTHER);
        await expect(
          changes.renameAgent(
            {
              userId: OTHER,
              userEmail: `${OTHER}@example.com`,
              organizationId: ORG,
              scope: "session",
            },
            agent.id,
            "second",
          ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(
          (await db.agent.findUniqueOrThrow({ where: { id: agent.id } })).name,
        ).toBe("first");
      });
    });

    describe("disconnecting", () => {
      it("takes the agent, its credential and its rules, leaves one audit row, and tells the gateway once", async () => {
        const agent = await connect(VAULT, ORG, "first");
        const kept = await connect(VAULT, ORG, "kept");
        const rule = await giveRule(VAULT, agent.id);
        const keptRule = await giveRule(VAULT, kept.id);

        const res = await call("DELETE", `/agents/${agent.id}`);
        expect(res.status).toBe(204);
        expect(res.text).toBe("");

        expect(await db.agent.count({ where: { id: agent.id } })).toBe(0);
        expect(
          await db.agentCredential.count({ where: { agentId: agent.id } }),
        ).toBe(0);
        expect(
          await db.agentProfile.count({ where: { agentId: agent.id } }),
        ).toBe(0);
        expect(await db.policyRuleV2.count({ where: { id: rule.id } })).toBe(0);
        // The other agent on the vault is untouched.
        expect(await db.agent.count({ where: { id: kept.id } })).toBe(1);
        expect(
          await db.agentCredential.count({
            where: { agentId: kept.id, revokedAt: null },
          }),
        ).toBe(1);
        expect(
          await db.policyRuleV2.count({ where: { id: keptRule.id } }),
        ).toBe(1);

        expect(await auditRows(ORG)).toEqual([
          {
            action: "delete",
            status: "success",
            source: "api",
            userId: USER,
            workspaceId: VAULT,
            actorKind: "user",
            metadata: { agentId: agent.id, name: "first", vaultId: VAULT },
          },
        ]);

        // One call, to the door for the api, naming the vault. Nothing of
        // the caller and no credential is in it.
        expect(outgoing).toHaveLength(1);
        expect(outgoing[0]?.url).toBe(`${GATEWAY}/internal/cache/invalidate`);
        expect(JSON.parse(outgoing[0]?.body ?? "null")).toEqual({
          workspaceIds: [VAULT],
        });
        const sent = JSON.stringify(outgoing);
        expect(sent).not.toContain(agent.credential);
        expect(sent).not.toContain(`s-${USER}`);

        // It left the vault's list, and reads as gone.
        const list = await call("GET", `/agents?vault=${VAULT}`);
        expect(list.status).toBe(200);
        expect(list.text).not.toContain(agent.id);
        expect(list.text).toContain(kept.id);
        expect((await call("GET", `/agents/${agent.id}`)).status).toBe(404);
        // A second disconnect finds nothing.
        expect((await call("DELETE", `/agents/${agent.id}`)).status).toBe(404);
        expect(await auditRows(ORG)).toHaveLength(1);
      });

      it("a rule of the organization that named only the agent goes with it, and the organization is flushed", async () => {
        const agent = await connect(VAULT, ORG, "first");
        const kept = await connect(VAULT2, ORG, "kept");
        await giveOrganizationRule("only-first", [agent.id]);
        await giveOrganizationRule("both", [agent.id, kept.id]);

        expect((await call("DELETE", `/agents/${agent.id}`)).status).toBe(204);

        // Left behind, the first rule would have no identity and so be for
        // every agent of the organization. It is gone in both copies.
        expect(await organizationRules("only-first")).toEqual([]);
        // A rule that names another agent too keeps that one.
        expect(await organizationRules("both")).toEqual([
          { identities: [{ agentId: kept.id }] },
          { identities: [{ agentId: kept.id }] },
        ]);
        // The vault, then the whole organization: every vault read the rule.
        expect(outgoing.map((o): unknown => JSON.parse(o.body))).toEqual([
          { workspaceIds: [VAULT] },
          { organizationId: ORG },
        ]);

        // No rule of the organization went: the vault alone is flushed.
        outgoing.length = 0;
        expect((await call("DELETE", `/agents/${kept.id}`)).status).toBe(204);
        expect(await organizationRules("both")).toEqual([]);
      });

      it("waits for the organization's policy lock when one of its rules names the agent, and takes none otherwise", async () => {
        const named = await connect(VAULT, ORG, "named");
        const plain = await connect(VAULT, ORG, "plain");
        await giveOrganizationRule("only-named", [named.id]);
        const { lockScope } = await import("../../services/policy-service.js");
        // Someone else holds the organization's policy lock, as a write of
        // one of its rules does. Whether a disconnect waits for it.
        const waitsFor = async (agentId: string) => {
          let release = () => {};
          const released = new Promise<void>((resolve) => (release = resolve));
          let locked = () => {};
          const isLocked = new Promise<void>((resolve) => (locked = resolve));
          const holder = db.$transaction(
            async (tx) => {
              await lockScope(tx, {
                scope: "organization",
                organizationId: ORG,
              });
              locked();
              await released;
            },
            { timeout: 20_000 },
          );
          await isLocked;
          const disconnecting = db.$transaction((tx) =>
            changes.disconnectAgentInTx(tx, ORG, agentId, VAULT),
          );
          const waited = await waitForLockWaiters(db, {
            queryLike: "%pg_advisory_xact_lock%",
            timeoutMs: 1_500,
          }).then(
            () => true,
            () => false,
          );
          release();
          await holder;
          return { waited, gone: await disconnecting };
        };

        const first = await waitsFor(plain.id);
        expect(first.waited).toBe(false);
        expect(first.gone).toMatchObject({ organizationRuleWent: false });

        const second = await waitsFor(named.id);
        expect(second.waited).toBe(true);
        expect(second.gone).toMatchObject({ organizationRuleWent: true });
        expect(await organizationRules("only-named")).toEqual([]);
      });

      it("no log line and no audit row carries the credential", async () => {
        const agent = await connect(VAULT, ORG, "first");
        expect((await call("DELETE", `/agents/${agent.id}`)).status).toBe(204);
        const secret = agent.credential.split("_")[3] ?? "";
        expect(secret).toHaveLength(43);
        const rows = JSON.stringify(await auditRows(ORG));
        for (const text of [logLines.join("\n"), rows]) {
          expect(text).not.toContain(agent.credential);
          expect(text).not.toContain(secret);
        }
      });

      it("answers 404 for another organization's agent and for no agent, the same, and changes nothing", async () => {
        const foreign = await connect(OTHER_VAULT, OTHER_ORG, "theirs");
        const res = await call("DELETE", `/agents/${foreign.id}`);
        const none = await call("DELETE", "/agents/no-such-agent");
        expect(res.status).toBe(404);
        expect(none.status).toBe(404);
        expect(errorOf(res.text)).toEqual(errorOf(none.text));
        expect(await db.agent.count({ where: { id: foreign.id } })).toBe(1);
        expect(
          await db.agentCredential.count({
            where: { agentId: foreign.id, revokedAt: null },
          }),
        ).toBe(1);
        expect(await auditRows(ORG)).toEqual([]);
        expect(await auditRows(OTHER_ORG)).toEqual([]);
        expect(outgoing).toEqual([]);
      });

      it("answers 403 for an agent on a vault the person cannot use, and changes nothing", async () => {
        const agent = await connect(VAULT2, ORG, "first");
        denied.add(VAULT2);
        const res = await call("DELETE", `/agents/${agent.id}`);
        expect(res.status).toBe(403);
        expect(await db.agent.count({ where: { id: agent.id } })).toBe(1);
        expect(await auditRows(ORG)).toEqual([]);
        expect(outgoing).toEqual([]);
      });

      it("the step itself is fenced by the organization, whoever calls it", async () => {
        const foreign = await connect(OTHER_VAULT, OTHER_ORG, "theirs");
        const gone = await db.$transaction((tx) =>
          changes.disconnectAgentInTx(tx, ORG, foreign.id),
        );
        expect(gone).toBeNull();
        expect(await db.agent.count({ where: { id: foreign.id } })).toBe(1);
      });

      it("the step leaves alone an agent that is not on the vault the caller was checked for", async () => {
        const agent = await connect(VAULT2, ORG, "first");
        const rule = await giveRule(VAULT2, agent.id);
        const gone = await db.$transaction((tx) =>
          changes.disconnectAgentInTx(tx, ORG, agent.id, VAULT),
        );
        expect(gone).toBeNull();
        expect(await db.agent.count({ where: { id: agent.id } })).toBe(1);
        expect(await db.policyRuleV2.count({ where: { id: rule.id } })).toBe(1);
        // With the vault it is on, the same step takes it.
        const taken = await db.$transaction((tx) =>
          changes.disconnectAgentInTx(tx, ORG, agent.id, VAULT2),
        );
        expect(taken).toMatchObject({ id: agent.id, vaultId: VAULT2 });
        expect(await db.agent.count({ where: { id: agent.id } })).toBe(0);
      });

      it("an agent moved to a vault the person cannot use, after the check, is not disconnected", async () => {
        const agent = await connect(VAULT, ORG, "first");
        const rule = await giveRule(VAULT, agent.id);
        // The person may use the first vault and not the second.
        denied.add(VAULT2);
        duringCheck = async () => {
          await db.agent.update({
            where: { id: agent.id },
            data: { workspaceId: VAULT2 },
          });
        };
        await expect(
          changes.disconnectAgent(
            {
              userId: USER,
              userEmail: `${USER}@example.com`,
              organizationId: ORG,
              scope: "session",
            },
            agent.id,
          ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        // The move ran: the check was passed for the first vault.
        expect(duringCheck).toBeNull();
        const row = await db.agent.findUniqueOrThrow({
          where: { id: agent.id },
        });
        expect(row.workspaceId).toBe(VAULT2);
        expect(
          await db.agentCredential.count({
            where: { agentId: agent.id, revokedAt: null },
          }),
        ).toBe(1);
        expect(await db.policyRuleV2.count({ where: { id: rule.id } })).toBe(1);
        expect(await auditRows(ORG)).toEqual([]);
        expect(outgoing).toEqual([]);
      });

      it("keeps the agent when its audit row cannot be written", async () => {
        const agent = await connect(VAULT, ORG, "first");
        const rule = await giveRule(VAULT, agent.id);
        // A caller the access check lets in, who is no member of the
        // organization: only the audit writer refuses, at the end of the
        // step, so the whole step is undone.
        letIn.add(OTHER);
        await expect(
          changes.disconnectAgent(
            {
              userId: OTHER,
              userEmail: `${OTHER}@example.com`,
              organizationId: ORG,
              scope: "session",
            },
            agent.id,
          ),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await db.agent.count({ where: { id: agent.id } })).toBe(1);
        expect(
          await db.agentCredential.count({
            where: { agentId: agent.id, revokedAt: null },
          }),
        ).toBe(1);
        expect(await db.policyRuleV2.count({ where: { id: rule.id } })).toBe(1);
        expect(outgoing).toEqual([]);
      });
    });

    describe("who may call", () => {
      it("a key with manage may, a key with approve alone may not", async () => {
        const agent = await connect(VAULT, ORG, "first");
        const approve = await makeKey(["approve"]);
        const manage = await makeKey(["manage"]);
        for (const [method, body] of [
          ["PATCH", { name: "second" }],
          ["DELETE", undefined],
        ] as const) {
          const res = await call(method, `/agents/${agent.id}`, body, {
            bearer: approve,
          });
          expect(res.status, method).toBe(403);
        }
        expect(await db.agent.count({ where: { id: agent.id } })).toBe(1);
        const renamed = await call(
          "PATCH",
          `/agents/${agent.id}`,
          { name: "second" },
          { bearer: manage },
        );
        expect(renamed.status).toBe(200);
        const gone = await call("DELETE", `/agents/${agent.id}`, undefined, {
          bearer: manage,
        });
        expect(gone.status).toBe(204);
      });

      it("an agent's own credential and a connect token are refused, and change nothing", async () => {
        const agent = await connect(VAULT, ORG, "first");
        const token = credentials.makeCredential("connect");
        await db.connectToken.create({
          data: {
            organizationId: ORG,
            vaultId: VAULT,
            tokenId: token.tokenId,
            secretHash: token.secretHash,
            createdByUserId: USER,
          },
        });
        // A live agent credential is told this is a person's call (403),
        // a connect token is a bad key here (401). Either way nothing moves.
        for (const [bearer, status] of [
          [agent.credential, 403],
          [token.token, 401],
        ] as const) {
          for (const [method, body] of [
            ["PATCH", { name: "second" }],
            ["DELETE", undefined],
          ] as const) {
            const res = await call(method, `/agents/${agent.id}`, body, {
              bearer,
            });
            expect(res.status, method).toBe(status);
          }
        }
        const row = await db.agent.findUniqueOrThrow({
          where: { id: agent.id },
        });
        expect(row.name).toBe("first");
        expect(await auditRows(ORG)).toEqual([]);
      });
    });
  },
);

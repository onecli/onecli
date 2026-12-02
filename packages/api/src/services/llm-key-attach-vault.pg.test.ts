import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { deferred, proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * A vault's agents and its LLM keys, on REAL PostgreSQL, two organizations.
 *
 * Laws:
 *  - the automatic key attach never changes a permission someone set: a
 *    key the vault holds at "never" stays so. It writes only where the key
 *    has no permission, and then the key is allowed for every agent on the
 *    vault, and no rule ever names an agent;
 *  - it names each agent that gained the key, oldest first, and leaves
 *    alone an agent that could already reach a key;
 *  - a delete that waits too long for the vault's lock fails as busy and
 *    writes nothing.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Agents = typeof import("./agent-service");
type Policy = typeof import("./policy-service");
type Permissions = typeof import("./permission-service");
type Level = import("./permission-service").PermissionLevel;

let db: Db;
let agents: Agents;
let policy: Policy;
let permissions: Permissions;

const P = "acv-";
const ORG = `${P}org`;
const OTHER = `${P}org-2`;
const ORGS = [ORG, OTHER];
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const VAULT_OTHER = `${P}vault-other`;
const WORKSPACES = [VAULT, VAULT_2, VAULT_OTHER];
const USER = `${P}user`;
const KEY = `${P}key`;

const reset = async () => {
  await db.auditLog.deleteMany({ where: { workspaceId: { in: WORKSPACES } } });
  await db.policyRuleV2.deleteMany({
    where: {
      OR: [
        { workspaceId: { in: WORKSPACES } },
        { organizationId: { in: ORGS } },
      ],
    },
  });
  await db.agentProfile.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.agent.deleteMany({ where: { workspaceId: { in: WORKSPACES } } });
  await db.secret.deleteMany({
    where: {
      OR: [
        { workspaceId: { in: WORKSPACES } },
        { organizationId: { in: ORGS } },
      ],
    },
  });
  await db.workspace.deleteMany({ where: { id: { in: WORKSPACES } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  await db.user.deleteMany({ where: { id: USER } });
};

const profileOf = async (vaultId: string) =>
  (await db.accessProfileVault.findFirstOrThrow({ where: { vaultId } }))
    .profileId;

/** Rules of any status that name the agent itself. */
const rulesNaming = (agentId: string) =>
  db.policyRuleIdentity.count({ where: { agentId } });

const makeKey = (
  id: string,
  over: { workspaceId: string } | { organizationId: string },
) =>
  db.secret.create({
    data: {
      id,
      name: id,
      type: "anthropic",
      hostPattern: "api.anthropic.com",
      valueSource: "inline",
      encryptedValue: `enc:${id}`,
      ...("workspaceId" in over
        ? { scope: "workspace", workspaceId: over.workspaceId }
        : { scope: "organization", organizationId: over.organizationId }),
    },
  });

/** The key's level on the vault as the gateway reads it, or null. */
const levelOf = async (secretId: string, vaultId = VAULT) =>
  permissions.itemPermissionsFrom(
    { table: "secret", id: secretId },
    await permissions.loadVaultPermissionRules(ORG, vaultId),
  ).item;

/** Every rule row of the vault, any status, with its targets. */
const rulesOf = async (workspaceId: string) =>
  JSON.stringify(
    await db.policyRuleV2.findMany({
      where: { workspaceId },
      include: { identities: true, targets: true },
      orderBy: { id: "asc" },
    }),
  );

/** Someone sets the key's permission on the vault, and it is live. */
const setLevel = (secretId: string, level: Level) =>
  db.$transaction(async (tx) => {
    const base = { scope: "workspace" as const, workspaceId: VAULT };
    await policy.lockScope(tx, base);
    await permissions.writeItemPermissionsInTx(
      tx,
      ORG,
      VAULT,
      { table: "secret", id: secretId },
      { item: level, tools: [] },
      USER,
    );
    await policy.publishDraftInTx(tx, base, USER);
  });

/** An agent on the vault's profile, as connecting one makes it. */
const create = async (vaultId: string, id: string) => {
  const profileId = await profileOf(vaultId);
  const organizationId = vaultId === VAULT_OTHER ? OTHER : ORG;
  return db.agent.create({
    data: {
      id,
      workspaceId: vaultId,
      name: id,
      identifier: id,
      profile: { create: { profileId, organizationId } },
    },
    select: { id: true },
  });
};

describe.skipIf(!PROOF_URL)(
  "a vault's agents and keys (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      ({ db } = await import("@onecli/db"));
      agents = await import("./agent-service");
      policy = await import("./policy-service");
      permissions = await import("./permission-service");
    });

    afterAll(async () => {
      await reset();
      await db.$disconnect();
    });

    beforeEach(async () => {
      const providers = await import("../providers");
      providers.initRuleActionGate({ assertAllowed: async () => {} });
      providers.initPolicyValidator({ validate: async () => {} });
      await reset();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service");
      await db.user.create({
        data: { id: USER, email: `${USER}@example.com`, externalAuthId: USER },
      });
      for (const id of ORGS) {
        await db.organization.create({ data: { id, name: id, slug: id } });
      }
      for (const [id, organizationId] of [
        [VAULT, ORG],
        [VAULT_2, ORG],
        [VAULT_OTHER, OTHER],
      ] as const) {
        await db.workspace.create({
          data: {
            id,
            name: id,
            slug: id,
            organizationId,
            accessProfile: vaultAccessProfileCreate(organizationId),
          },
        });
      }
    });

    it("attaches a later key add-only and names each agent that gained it", async () => {
      const autoAttach = await import("./llm-autoattach-service");
      const one = await create(VAULT, `${P}keyless-1`);
      const two = await create(VAULT, `${P}keyless-2`);
      await makeKey(KEY, { workspaceId: VAULT });
      // The audit row is written in the name of a member of the organization.
      await db.organizationMember.create({
        data: {
          organizationId: ORG,
          userId: USER,
          userEmail: `${USER}@example.com`,
          role: "owner",
        },
      });

      // No permission yet: allowed, once, for the vault (so for both agents).
      const first = await autoAttach.attachLlmKeyToKeylessAgents(
        VAULT,
        KEY,
        USER,
      );
      // Both held no key and both hold this one now: both are named,
      // whichever of them the one write was made for.
      const both = [one.id, two.id].sort();
      expect([...first.agentIds].sort()).toEqual(both);
      expect(await levelOf(KEY)).toBe("allow");
      expect(await rulesNaming(one.id)).toBe(0);
      expect(await rulesNaming(two.id)).toBe(0);
      // One audit row, and it names both.
      const audited = await db.auditLog.findMany({
        where: { workspaceId: VAULT, service: "grant" },
        select: { metadata: true },
      });
      expect(audited).toHaveLength(1);
      const named = both.filter((id) =>
        JSON.stringify(audited[0]?.metadata).includes(id),
      );
      expect(named).toEqual(both);

      // Someone turns it to never. A second key run leaves it alone.
      await db.policyRuleV2.deleteMany({
        where: { workspaceId: VAULT, source: "permission" },
      });
      await setLevel(KEY, "never");
      const before = await rulesOf(VAULT);
      const second = await autoAttach.attachLlmKeyToKeylessAgents(
        VAULT,
        KEY,
        USER,
      );
      expect(second.agentIds).toEqual([]);
      expect(await levelOf(KEY)).toBe("never");
      expect(await rulesOf(VAULT)).toBe(before);
    });

    it("names the agents oldest first, also when the ids and the order they were written in say otherwise", async () => {
      const autoAttach = await import("./llm-autoattach-service");
      const profileId = await profileOf(VAULT);
      // Written first and first by id, but made later.
      const NEWER = `${P}a-newer`;
      const OLDER = `${P}z-older`;
      for (const [id, day] of [
        [NEWER, 2],
        [OLDER, 1],
      ] as const) {
        await db.agent.create({
          data: {
            id,
            workspaceId: VAULT,
            name: id,
            identifier: id,
            createdAt: new Date(Date.UTC(2026, 0, day)),
            profile: { create: { profileId, organizationId: ORG } },
          },
        });
      }
      await makeKey(KEY, { workspaceId: VAULT });

      const { agentIds } = await autoAttach.attachLlmKeyToKeylessAgents(
        VAULT,
        KEY,
        USER,
      );

      expect(agentIds).toEqual([OLDER, NEWER]);
    });

    it("an agent that already holds the key is not named again, and one that holds another key is left alone", async () => {
      const autoAttach = await import("./llm-autoattach-service");
      const OTHER_KEY = `${P}other-key`;
      await makeKey(OTHER_KEY, { workspaceId: VAULT });
      // The vault allows a key already: its agent can reach that one.
      await setLevel(OTHER_KEY, "allow");
      await create(VAULT, `${P}has-a-key`);
      await makeKey(KEY, { workspaceId: VAULT });
      const before = await rulesOf(VAULT);

      const first = await autoAttach.attachLlmKeyToKeylessAgents(
        VAULT,
        KEY,
        USER,
      );
      // It could reach a key before: nothing is written, no one is named.
      expect(first.agentIds).toEqual([]);
      expect(await rulesOf(VAULT)).toBe(before);
      expect(await levelOf(KEY)).toBeNull();

      // The same for the key it holds: a second run names no one.
      const again = await autoAttach.attachLlmKeyToKeylessAgents(
        VAULT,
        OTHER_KEY,
        USER,
      );
      expect(again.agentIds).toEqual([]);
      expect(await rulesOf(VAULT)).toBe(before);
    });

    it("a delete that waits too long for the vault's lock fails as busy, and writes nothing", async () => {
      const { Hono } = await import("hono");
      const { errorHandler } = await import("../middleware/error-handler");
      const { ServiceError } = await import("./errors");
      const { Prisma } = await import("@onecli/db");
      const { lockOrganization } = await import("./vault-move/apply");
      const existing = await create(VAULT, `${P}existing`);
      const gate = deferred();
      const locked = deferred();
      const holder = db.$transaction(
        async (tx) => {
          await lockOrganization(tx, ORG, [VAULT]);
          locked.release();
          await gate.promise;
        },
        { timeout: 30_000 },
      );
      await locked.promise;
      // Held past the 5 s a product transaction is given, then freed.
      const HELD_MS = 6_500;
      const freed = setTimeout(gate.release, HELD_MS);
      const started = Date.now();

      // What a caller of the API gets for each: the product's error handler
      // over the service's own error.
      const answer = async (work: Promise<unknown>) => {
        const error = await work.then(
          () => null,
          (err: unknown) => err,
        );
        const waitedMs = Date.now() - started;
        const app = new Hono();
        app.onError(errorHandler);
        app.get("/", () => {
          throw error;
        });
        const res = await app.request("/");
        return {
          service: error instanceof ServiceError,
          code:
            error instanceof Prisma.PrismaClientKnownRequestError
              ? error.code
              : null,
          untilTheLockWasFree: waitedMs >= HELD_MS - 200,
          status: res.status,
          body: await res.json(),
        };
      };
      const removed = await answer(agents.deleteAgent(VAULT, existing.id));
      clearTimeout(freed);
      gate.release();
      await holder;

      const expected = {
        service: false,
        code: "P2028",
        untilTheLockWasFree: true,
        status: 503,
        body: {
          error: { message: "OneCLI is busy. Try again.", type: "api_error" },
        },
      };
      expect(removed).toEqual(expected);
      // Once the lock is free, the delete does not land late.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(
        (await db.agent.findMany({ where: { workspaceId: VAULT } })).map(
          (a) => a.id,
        ),
      ).toEqual([existing.id]);
      expect(
        await db.agentProfile.count({ where: { organizationId: ORG } }),
      ).toBe(1);
    }, 30_000);
  },
);

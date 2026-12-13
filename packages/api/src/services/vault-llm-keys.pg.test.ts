import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { deferred, proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * A vault and its LLM keys, on REAL PostgreSQL, two organizations.
 *
 * Laws:
 *  - the automatic allow of a vault's first LLM key never changes a
 *    permission someone set: a key the vault holds at "never" stays so. It
 *    writes only where the key has no permission, and then the key is
 *    allowed on the vault, by a rule that names the vault's access record
 *    and nothing else;
 *  - a vault that can already reach a key is left alone;
 *  - a vault rule write that waits too long for the vault's lock fails as
 *    busy and writes nothing.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Policy = typeof import("./policy-service");
type Permissions = typeof import("./permission-service");
type Level = import("./permission-service").PermissionLevel;

let db: Db;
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

/** The identities of every rule of the vault, any status, each once. */
const identitiesOn = async (vaultId: string) => [
  ...new Set(
    (
      await db.policyRuleIdentity.findMany({
        where: { rule: { workspaceId: vaultId } },
        select: { profileId: true, userId: true, groupId: true },
      })
    ).map((i) => JSON.stringify(i)),
  ),
];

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
  permissions.servicePermissionsFrom(
    { table: "secret", id: secretId },
    await permissions.loadVaultPermissionRules(ORG, vaultId),
  ).service;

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
    await permissions.writeServicePermissionsInTx(
      tx,
      ORG,
      VAULT,
      { table: "secret", id: secretId },
      { service: level, tools: [] },
      USER,
    );
    await policy.publishDraftInTx(tx, base, USER);
  });

describe.skipIf(!PROOF_URL)(
  "a vault and its LLM keys (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      ({ db } = await import("@onecli/db"));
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

    it("allows a first key once, by the vault's access record alone, and never writes over a level someone set", async () => {
      const allow = await import("./llm-key-vault-allow");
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

      // No permission yet: allowed, once, for the vault.
      const first = await allow.allowLlmKeyOnKeylessVault(VAULT, KEY, USER);
      expect(first).toEqual({ allowed: true });
      expect(await levelOf(KEY)).toBe("allow");
      // Every rule of the vault names its access record, and no one else.
      expect(await identitiesOn(VAULT)).toEqual([
        JSON.stringify({
          profileId: await profileOf(VAULT),
          userId: null,
          groupId: null,
        }),
      ]);
      // One audit row, and it names the key and the rule that did it.
      const audited = await db.auditLog.findMany({
        where: { workspaceId: VAULT, resource: "policy" },
        select: { metadata: true },
      });
      expect(audited).toEqual([
        { metadata: { secretId: KEY, auto: "llm-key-vault-allow" } },
      ]);

      // Someone turns it to never. A second run leaves it alone.
      await db.policyRuleV2.deleteMany({
        where: { workspaceId: VAULT, source: "permission" },
      });
      await setLevel(KEY, "never");
      const before = await rulesOf(VAULT);
      const second = await allow.allowLlmKeyOnKeylessVault(VAULT, KEY, USER);
      expect(second).toEqual({ allowed: false });
      expect(await levelOf(KEY)).toBe("never");
      expect(await rulesOf(VAULT)).toBe(before);
    });

    it("a vault that already reaches a key is left alone, for a new key and for the one it has", async () => {
      const allow = await import("./llm-key-vault-allow");
      const OTHER_KEY = `${P}other-key`;
      await makeKey(OTHER_KEY, { workspaceId: VAULT });
      // The vault allows a key already: its sessions can reach that one.
      await setLevel(OTHER_KEY, "allow");
      await makeKey(KEY, { workspaceId: VAULT });
      const before = await rulesOf(VAULT);

      const first = await allow.allowLlmKeyOnKeylessVault(VAULT, KEY, USER);
      // It could reach a key before: nothing is written.
      expect(first).toEqual({ allowed: false });
      expect(await rulesOf(VAULT)).toBe(before);
      expect(await levelOf(KEY)).toBeNull();

      // The same for the key it has: a second run writes nothing.
      const again = await allow.allowLlmKeyOnKeylessVault(
        VAULT,
        OTHER_KEY,
        USER,
      );
      expect(again).toEqual({ allowed: false });
      expect(await rulesOf(VAULT)).toBe(before);
    });

    it("a vault rule write that waits too long for the vault's lock fails as busy, and writes nothing", async () => {
      const { Hono } = await import("hono");
      const { errorHandler } = await import("../middleware/error-handler");
      const { ServiceError } = await import("./errors");
      const { Prisma } = await import("@onecli/db");
      // Another writer of the vault, holding its scope lock.
      const { lockScope } = await import("./policy-service");
      const before = await rulesOf(VAULT);
      const gate = deferred();
      const locked = deferred();
      const holder = db.$transaction(
        async (tx) => {
          await lockScope(tx, { scope: "workspace", workspaceId: VAULT });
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
      const written = await answer(
        policy.createPolicyRule(
          { workspaceId: VAULT },
          {
            name: "block while the vault is locked",
            action: "block",
            identities: [],
            targets: [{ kind: "network", hostPattern: "api.acv.example" }],
          },
          USER,
        ),
      );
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
      expect(written).toEqual(expected);
      // Once the lock is free, the write does not land late.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await rulesOf(VAULT)).toBe(before);
    }, 30_000);
  },
);

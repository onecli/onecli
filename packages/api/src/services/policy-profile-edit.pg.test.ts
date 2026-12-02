import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  deferred,
  proofDatabaseUrl,
  waitForLockWaiters,
} from "../testing/pg-proof.js";

/**
 * A `/v1` rule edit on a rule that names a vault's profile, on REAL
 * PostgreSQL, two organizations.
 *
 * The `/v1` rule shape has no profile identity, so the identities a `/v1`
 * edit sends never hold it. Replacing the rule's identities would drop the
 * profile one: the rule would stop applying to its vault, or apply to
 * everyone. Laws:
 *  - an edit that sends identities is refused with CONFLICT, and no row
 *    changes, in the draft or in what is published;
 *  - it is refused before any other check, so the caller learns why;
 *  - an edit that sends no identities still works, and the profile
 *    identity stays;
 *  - a rule with no profile identity is edited as before;
 *  - another organization's rule answers NOT_FOUND, never CONFLICT;
 *  - a rule that gains its profile identity while the edit waits for the
 *    scope lock is refused too.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Policy = typeof import("./policy-service");

let db: Db;
let policy: Policy;

const P = "ppe-";
const ORG = `${P}org`;
const OTHER = `${P}org-2`;
const ORGS = [ORG, OTHER];
const VAULT = `${P}vault`;
const VAULT_OTHER = `${P}vault-other`;
const VAULTS = [VAULT, VAULT_OTHER];
const AGENT = `${P}agent`;
const OWNER = `${P}owner`;
const HOST = "api.ppe.example";

const WS_SCOPE = { workspaceId: VAULT };
const ORG_SCOPE = { organizationId: ORG };

const reset = async () => {
  await db.policyRuleV2.deleteMany({
    where: {
      OR: [{ workspaceId: { in: VAULTS } }, { organizationId: { in: ORGS } }],
    },
  });
  await db.agentProfile.deleteMany({ where: { organizationId: { in: ORGS } } });
  await db.agent.deleteMany({ where: { workspaceId: { in: VAULTS } } });
  await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  await db.user.deleteMany({ where: { id: OWNER } });
};

/** Every copy of every rule of both organizations, with its identities. */
const snapshot = async () =>
  JSON.stringify(
    await db.policyRuleV2.findMany({
      where: {
        OR: [{ workspaceId: { in: VAULTS } }, { organizationId: { in: ORGS } }],
      },
      include: { identities: true, targets: true },
      orderBy: { id: "asc" },
    }),
  );

const profileOf = async (vaultId: string) =>
  (await db.accessProfileVault.findFirstOrThrow({ where: { vaultId } }))
    .profileId;

/** The draft rule's identities as `agent|user|group|profile` keys, sorted. */
const identitiesOf = async (ruleId: string) =>
  (
    await db.policyRuleIdentity.findMany({
      where: { ruleId },
      select: { agentId: true, userId: true, groupId: true, profileId: true },
    })
  )
    .map((i) =>
      i.profileId
        ? `profile:${i.profileId}`
        : i.agentId
          ? `agent:${i.agentId}`
          : i.userId
            ? `user:${i.userId}`
            : `group:${i.groupId}`,
    )
    .sort();

/** The identities of the rule's copy in the latest published generation. */
const publishedIdentitiesOf = async (
  where: { workspaceId: string } | { organizationId: string },
  logicalId: string,
) => {
  const gen = await db.policyRuleV2.aggregate({
    where: { ...where, status: "published" },
    _max: { generation: true },
  });
  const row = await db.policyRuleV2.findFirstOrThrow({
    where: {
      ...where,
      status: "published",
      generation: gen._max.generation ?? 0,
      logicalId,
    },
    select: { id: true },
  });
  return identitiesOf(row.id);
};

/**
 * A custom block rule, then its agent identity replaced by the vault's
 * profile identity on the draft and published, as the vault move leaves a
 * rule that named a moved agent.
 */
const ruleOnProfile = async (
  scope: { workspaceId: string } | { organizationId: string },
  vaultId = VAULT,
) => {
  const created = await policy.createPolicyRule(
    scope,
    {
      name: "block for the vault",
      action: "block",
      identities: [],
      targets: [{ kind: "network", hostPattern: HOST }],
    },
    OWNER,
  );
  const profileId = await profileOf(vaultId);
  await db.policyRuleIdentity.create({
    data: { ruleId: created.id, profileId },
  });
  await policy.publishPolicy(scope, OWNER);
  return { id: created.id, logicalId: created.logicalId, profileId };
};

const codeOf = async (work: Promise<unknown>): Promise<string> => {
  const { ServiceError } = await import("./errors");
  try {
    await work;
  } catch (err) {
    if (err instanceof ServiceError) return `${err.code}: ${err.message}`;
    throw err;
  }
  return "no error";
};

describe.skipIf(!PROOF_URL)(
  "a /v1 rule edit on a rule naming a vault's profile (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      ({ db } = await import("@onecli/db"));
      policy = await import("./policy-service");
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
        data: {
          id: OWNER,
          email: `${OWNER}@example.com`,
          externalAuthId: OWNER,
        },
      });
      for (const [organizationId, vaultId] of [
        [ORG, VAULT],
        [OTHER, VAULT_OTHER],
      ] as const) {
        await db.organization.create({
          data: {
            id: organizationId,
            name: organizationId,
            slug: organizationId,
          },
        });
        await db.organizationMember.create({
          data: {
            organizationId,
            userId: OWNER,
            userEmail: `${OWNER}@example.com`,
            role: "owner",
          },
        });
        await db.workspace.create({
          data: {
            id: vaultId,
            name: vaultId,
            slug: vaultId,
            organizationId,
            accessProfile: vaultAccessProfileCreate(organizationId),
          },
        });
      }
      await db.agent.create({
        data: {
          id: AGENT,
          workspaceId: VAULT,
          name: AGENT,
          identifier: AGENT,
        },
      });
    });

    const CONFLICT = "CONFLICT: Edit this rule in its vault.";

    it("refuses an edit that sends identities, and changes no row", async () => {
      const rule = await ruleOnProfile(WS_SCOPE);
      const before = await snapshot();
      for (const identities of [[], [{ type: "agent" as const, id: AGENT }]]) {
        expect(
          await codeOf(
            policy.updatePolicyRule(WS_SCOPE, rule.id, { identities }, OWNER),
          ),
        ).toBe(CONFLICT);
      }
      // Nothing written and no generation published.
      expect(await snapshot()).toBe(before);
      expect(await identitiesOf(rule.id)).toEqual([
        `profile:${rule.profileId}`,
      ]);
      expect(await publishedIdentitiesOf(WS_SCOPE, rule.logicalId)).toEqual([
        `profile:${rule.profileId}`,
      ]);
    });

    it("refuses it on an organization rule too", async () => {
      const rule = await ruleOnProfile(ORG_SCOPE);
      const before = await snapshot();
      expect(
        await codeOf(
          policy.updatePolicyRule(
            ORG_SCOPE,
            rule.id,
            { name: "renamed", identities: [] },
            OWNER,
          ),
        ),
      ).toBe(CONFLICT);
      expect(await snapshot()).toBe(before);
    });

    it("refuses it before any other check", async () => {
      const rule = await ruleOnProfile(WS_SCOPE);
      // Alone, this pair of fields answers UNPROCESSABLE.
      const invalid = { requireApproval: true };
      expect(
        await codeOf(
          policy.updatePolicyRule(WS_SCOPE, rule.id, invalid, OWNER),
        ),
      ).toMatch(/^UNPROCESSABLE: /);
      expect(
        await codeOf(
          policy.updatePolicyRule(
            WS_SCOPE,
            rule.id,
            { ...invalid, identities: [] },
            OWNER,
          ),
        ),
      ).toBe(CONFLICT);
    });

    it("an edit that sends no identities works, and the profile identity stays", async () => {
      const rule = await ruleOnProfile(WS_SCOPE);
      const updated = await policy.updatePolicyRule(
        WS_SCOPE,
        rule.id,
        { name: "renamed", enabled: false },
        OWNER,
      );
      expect(updated).toMatchObject({ name: "renamed", enabled: false });
      expect(await identitiesOf(rule.id)).toEqual([
        `profile:${rule.profileId}`,
      ]);
      expect(await publishedIdentitiesOf(WS_SCOPE, rule.logicalId)).toEqual([
        `profile:${rule.profileId}`,
      ]);
    });

    it("a rule with no profile identity is edited as before", async () => {
      const created = await policy.createPolicyRule(
        WS_SCOPE,
        {
          name: "block everyone",
          action: "block",
          identities: [],
          targets: [{ kind: "network", hostPattern: HOST }],
        },
        OWNER,
      );
      const updated = await policy.updatePolicyRule(
        WS_SCOPE,
        created.id,
        { identities: [{ type: "agent", id: AGENT }] },
        OWNER,
      );
      expect(updated.identities).toEqual([{ type: "agent", id: AGENT }]);
      expect(await identitiesOf(created.id)).toEqual([`agent:${AGENT}`]);
      // The rule now names an agent and no vault: its identities can still
      // be replaced. Only a vault's identity stops the edit.
      const cleared = await policy.updatePolicyRule(
        WS_SCOPE,
        created.id,
        { identities: [] },
        OWNER,
      );
      expect(cleared.identities).toEqual([]);
      expect(await identitiesOf(created.id)).toEqual([]);
    });

    it("another organization's rule answers not found, never the conflict", async () => {
      // The same rule shape in the other organization's vault.
      const foreign = await ruleOnProfile(
        { workspaceId: VAULT_OTHER },
        VAULT_OTHER,
      );
      const before = await snapshot();
      for (const scope of [WS_SCOPE, ORG_SCOPE]) {
        expect(
          await codeOf(
            policy.updatePolicyRule(
              scope,
              foreign.id,
              { identities: [] },
              OWNER,
            ),
          ),
        ).toBe("NOT_FOUND: Policy rule not found.");
      }
      expect(await snapshot()).toBe(before);
    });

    it("the check itself reports a profile identity only inside the rule's own scope", async () => {
      const { policyScope } = await import("./policy-service");
      const own = await ruleOnProfile(WS_SCOPE);
      const foreign = await ruleOnProfile(
        { workspaceId: VAULT_OTHER },
        VAULT_OTHER,
      );
      const check = (
        scope: { workspaceId: string } | { organizationId: string },
        ruleId: string,
      ) =>
        codeOf(policy.assertNoProfileIdentity(db, policyScope(scope), ruleId));
      // Its own scope: reported.
      expect(await check(WS_SCOPE, own.id)).toBe(CONFLICT);
      expect(await check({ workspaceId: VAULT_OTHER }, foreign.id)).toBe(
        CONFLICT,
      );
      // Any other scope, same organization or not: nothing is reported.
      expect(await check(WS_SCOPE, foreign.id)).toBe("no error");
      expect(await check(ORG_SCOPE, foreign.id)).toBe("no error");
      expect(await check(ORG_SCOPE, own.id)).toBe("no error");
      expect(await check({ organizationId: OTHER }, own.id)).toBe("no error");
    });

    it("refuses a rule that gains its profile identity while the edit waits for the lock", async () => {
      const created = await policy.createPolicyRule(
        WS_SCOPE,
        {
          name: "block one agent",
          action: "block",
          identities: [{ type: "agent", id: AGENT }],
          targets: [{ kind: "network", hostPattern: HOST }],
        },
        OWNER,
      );
      const profileId = await profileOf(VAULT);
      const gate = deferred();
      const locked = deferred();
      // The other writer: it holds the vault's scope lock and turns the
      // agent identity into the profile's, as the vault move does.
      const mover = db.$transaction(async (tx) => {
        await policy.lockScope(tx, {
          scope: "workspace",
          workspaceId: VAULT,
        });
        await tx.policyRuleIdentity.deleteMany({
          where: { ruleId: created.id },
        });
        await tx.policyRuleIdentity.create({
          data: { ruleId: created.id, profileId },
        });
        locked.release();
        await gate.promise;
      });
      await locked.promise;
      // The edit reads no profile identity yet (uncommitted), then waits.
      const edit = codeOf(
        policy.updatePolicyRule(
          WS_SCOPE,
          created.id,
          { identities: [] },
          OWNER,
        ),
      );
      await waitForLockWaiters(db, { queryLike: "%pg_advisory_xact_lock%" });
      gate.release();
      await mover;
      expect(await edit).toBe(CONFLICT);
      expect(await identitiesOf(created.id)).toEqual([`profile:${profileId}`]);
    });
  },
);

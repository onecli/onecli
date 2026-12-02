import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * Never outside the vault, on REAL PostgreSQL: the
 * injectable set the readers report is the gateway's, so an organization
 * secret a rule names reaches no agent on a vault's profile, nor one with a
 * broken link. An agent with no profile row has no access: it gets
 * nothing.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;

const P = "s8vo-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const VAULT = `${P}vault`;
const ON = `${P}agent-on`;
const NONE = `${P}agent-none`;
const BROKEN = `${P}agent-broken`;
const VAULT_SECRET = `${P}secret-vault`;
const ORG_SECRET = `${P}secret-org`;
const ORGS = [ORG, OTHER_ORG];

const reset = async () => {
  await db.policyRuleV2.deleteMany({
    where: { logicalId: { startsWith: P } },
  });
  await db.agentProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.agent.deleteMany({ where: { workspaceId: VAULT } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: VAULT } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
};

describe.skipIf(!PROOF_URL)(
  "never outside the vault: the injectable set (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      ({ db } = await import("@onecli/db"));
    });

    afterAll(async () => {
      await reset();
      await db.$disconnect();
    });

    beforeEach(async () => {
      await reset();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service");
      for (const id of ORGS) {
        await db.organization.create({ data: { id, name: id, slug: id } });
      }
      await db.workspace.create({
        data: {
          id: VAULT,
          name: VAULT,
          slug: VAULT,
          organizationId: ORG,
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
      const profile = (
        await db.accessProfileVault.findFirstOrThrow({
          where: { vaultId: VAULT },
        })
      ).profileId;
      const foreignProfile = (
        await db.accessProfile.create({ data: { organizationId: OTHER_ORG } })
      ).id;
      for (const id of [ON, NONE, BROKEN]) {
        await db.agent.create({
          data: {
            id,
            workspaceId: VAULT,
            name: id,
            identifier: id,
          },
        });
      }
      await db.agentProfile.createMany({
        data: [
          { agentId: ON, profileId: profile, organizationId: ORG },
          {
            agentId: BROKEN,
            profileId: foreignProfile,
            organizationId: OTHER_ORG,
          },
        ],
      });
      await db.secret.create({
        data: {
          id: VAULT_SECRET,
          workspaceId: VAULT,
          name: VAULT_SECRET,
          type: "generic",
          encryptedValue: "x",
          hostPattern: "api.example.com",
        },
      });
      await db.secret.create({
        data: {
          id: ORG_SECRET,
          organizationId: ORG,
          scope: "organization",
          name: ORG_SECRET,
          type: "generic",
          encryptedValue: "x",
          hostPattern: "api.example.com",
        },
      });
      // One org rule naming the organization secret by id and by level,
      // for every path: the profile, the no-row agent, the broken one.
      await db.policyRuleV2.create({
        data: {
          scope: "organization",
          organizationId: ORG,
          status: "published",
          generation: 1,
          priority: 1,
          source: "custom",
          logicalId: `${P}org-rule`,
          name: "org secret for everyone",
          action: "allow",
          identities: {
            create: [
              { profileId: profile },
              { agentId: NONE },
              { agentId: BROKEN },
            ],
          },
          targets: {
            create: [
              { kind: "secret", secretId: ORG_SECRET },
              { kind: "secret", secretScope: "organization" },
              { kind: "secret", secretId: VAULT_SECRET },
            ],
          },
        },
      });
    });

    it("an organization secret reaches no agent unless shared; a no-row or broken agent gets nothing", async () => {
      const { injectableSecretWhere } = await import("./injectable-secrets");
      const idsFor = async (agentId: string) =>
        (
          await db.secret.findMany({
            where: await injectableSecretWhere({ id: agentId }, VAULT, ORG),
            select: { id: true },
          })
        )
          .map((s) => s.id)
          .sort();
      expect(await idsFor(ON)).toEqual([VAULT_SECRET]);
      // No profile row: no access, whatever a rule names.
      expect(await idsFor(NONE)).toEqual([]);
      expect(await idsFor(BROKEN)).toEqual([]);
    });

    it("a shared organization secret reaches the profile agent, another vault's secret never", async () => {
      const OTHER_VAULT = `${P}vault-2`;
      const OTHER_VAULT_SECRET = `${P}secret-vault-2`;
      await db.workspace.create({
        data: {
          id: OTHER_VAULT,
          name: OTHER_VAULT,
          slug: OTHER_VAULT,
          organizationId: ORG,
        },
      });
      await db.secret.create({
        data: {
          id: OTHER_VAULT_SECRET,
          workspaceId: OTHER_VAULT,
          // A vault's own row that also carries the organization id, a
          // state production holds: only `scope` keeps it out.
          organizationId: ORG,
          name: OTHER_VAULT_SECRET,
          type: "generic",
          encryptedValue: "x",
          hostPattern: "api.example.com",
        },
      });
      // The org rule names it too, so only the pool can keep it out.
      const rule = await db.policyRuleV2.findFirstOrThrow({
        where: { logicalId: `${P}org-rule` },
      });
      await db.policyRuleTarget.create({
        data: { ruleId: rule.id, kind: "secret", secretId: OTHER_VAULT_SECRET },
      });
      const hooks = await import("../providers/hooks/item-link-hooks");
      const asked: unknown[] = [];
      // The hook names the organization secret and, wrongly, another
      // vault's own secret: the pool's organization arm must keep that out.
      hooks.initItemLinkHooks({
        linkedItemIds: async (_client, ask) => {
          asked.push(ask);
          return [ORG_SECRET, OTHER_VAULT_SECRET];
        },
      });
      try {
        const { injectableSecretWhere } = await import("./injectable-secrets");
        const idsFor = async (agentId: string) =>
          (
            await db.secret.findMany({
              where: await injectableSecretWhere({ id: agentId }, VAULT, ORG),
              select: { id: true },
            })
          )
            .map((s) => s.id)
            .sort();
        expect(await idsFor(ON)).toEqual([ORG_SECRET, VAULT_SECRET].sort());
        expect(asked).toEqual([
          { organizationId: ORG, vaultId: VAULT, table: "secret" },
        ]);
        // The no-row agent has no access at all.
        expect(await idsFor(NONE)).toEqual([]);
      } finally {
        hooks.initItemLinkHooks(null);
        await db.secret.deleteMany({ where: { id: OTHER_VAULT_SECRET } });
        await db.workspace.deleteMany({ where: { id: OTHER_VAULT } });
      }
    });
  },
);

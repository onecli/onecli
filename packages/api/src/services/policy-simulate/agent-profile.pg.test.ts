import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * How the API's readers resolve an agent's vault profile,
 * on REAL PostgreSQL: the twin of the gateway's `find_agent_by_credential_id`
 * join.
 *
 *   - a profile on the agent's own vault resolves to its id;
 *   - an agent with no row is absent, and has no access;
 *   - a link that is gone, in another organization, or on another vault
 *     reads as broken, which matches no rule at all (fail closed);
 *   - the injectable-secrets reader injects a vault permission for an agent
 *     on the profile, never a leftover grant naming that agent, and nothing
 *     for a broken link.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;

const P = "s7prof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const ON = `${P}agent-on`;
const NONE = `${P}agent-none`;
const MISMATCH = `${P}agent-mismatch`;
const FOREIGN = `${P}agent-foreign`;
const SECRET = `${P}secret`;
const OLD_SECRET = `${P}secret-old`;

const ORGS = [ORG, OTHER_ORG];

const reset = async () => {
  const vaults = { in: [VAULT, VAULT_2] };
  await db.policyRuleV2.deleteMany({ where: { workspaceId: vaults } });
  await db.agentProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.agent.deleteMany({ where: { workspaceId: vaults } });
  await db.secret.deleteMany({ where: { workspaceId: vaults } });
  await db.workspace.deleteMany({ where: { id: vaults } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
};

describe.skipIf(!PROOF_URL)(
  "an agent's vault profile, as the readers resolve it (real PostgreSQL)",
  () => {
    let profile = "";
    let profile2 = "";
    let foreignProfile = "";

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
        await import("../access-profile-service");
      for (const id of ORGS) {
        await db.organization.create({ data: { id, name: id, slug: id } });
      }
      for (const id of [VAULT, VAULT_2]) {
        await db.workspace.create({
          data: {
            id,
            name: id,
            slug: id,
            organizationId: ORG,
            accessProfile: vaultAccessProfileCreate(ORG),
          },
        });
      }
      const linkOf = async (vaultId: string) =>
        (await db.accessProfileVault.findFirstOrThrow({ where: { vaultId } }))
          .profileId;
      profile = await linkOf(VAULT);
      profile2 = await linkOf(VAULT_2);
      foreignProfile = (
        await db.accessProfile.create({ data: { organizationId: OTHER_ORG } })
      ).id;
      for (const id of [ON, NONE, MISMATCH, FOREIGN]) {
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
          // Another vault's profile.
          { agentId: MISMATCH, profileId: profile2, organizationId: ORG },
          // A profile of another organization.
          {
            agentId: FOREIGN,
            profileId: foreignProfile,
            organizationId: OTHER_ORG,
          },
        ],
      });
      for (const id of [SECRET, OLD_SECRET]) {
        await db.secret.create({
          data: {
            id,
            workspaceId: VAULT,
            name: id,
            type: "generic",
            encryptedValue: "x",
            hostPattern: "api.example.com",
          },
        });
      }
    });

    it("resolves the profile, no row, and every broken link", async () => {
      const { agentProfilesOf, NO_ACCESS_PROFILE } =
        await import("./principal-set");
      const map = await agentProfilesOf(VAULT, ORG, [
        ON,
        NONE,
        MISMATCH,
        FOREIGN,
      ]);
      expect(map.get(ON)).toBe(profile);
      expect(map.has(NONE)).toBe(false);
      expect(map.get(MISMATCH)).toBe(NO_ACCESS_PROFILE);
      expect(map.get(FOREIGN)).toBe(NO_ACCESS_PROFILE);
      // The vault link gone: the same profile now reads as broken.
      await db.accessProfileVault.deleteMany({ where: { profileId: profile } });
      const gone = await agentProfilesOf(VAULT, ORG, [ON]);
      expect(gone.get(ON)).toBe(NO_ACCESS_PROFILE);
    });

    it("injects the vault permission, never a leftover grant, and nothing on a broken link", async () => {
      const perm = await import("../permission-service");
      const policy = await import("../policy-service");
      const scopeBase = { scope: "workspace" as const, workspaceId: VAULT };
      await db.$transaction(async (tx) => {
        await policy.lockScope(tx, scopeBase);
        await perm.writeItemPermissionsInTx(
          tx,
          ORG,
          VAULT,
          { table: "secret", id: SECRET },
          { item: "allow", tools: [] },
          null,
        );
        await policy.publishDraftInTx(tx, scopeBase, null);
      });
      // A leftover grant naming an agent itself, planted in the live
      // generation for the agent with no row and for the profile agent: a
      // rule naming one agent matches nobody, so neither injects it.
      const generation =
        (
          await db.policyRuleV2.aggregate({
            where: { workspaceId: VAULT, status: "published" },
            _max: { generation: true },
          })
        )._max.generation ?? 1;
      for (const agentId of [NONE, ON]) {
        await db.policyRuleV2.create({
          data: {
            scope: "workspace",
            workspaceId: VAULT,
            status: "published",
            generation,
            priority: 50,
            source: "grant",
            logicalId: `leftover-${agentId}`,
            name: `leftover ${agentId}`,
            action: "allow",
            identities: { create: [{ agentId }] },
            targets: { create: [{ kind: "secret", secretId: OLD_SECRET }] },
          },
        });
      }
      const { injectableSecretWhere } = await import("../injectable-secrets");
      const idsFor = async (agentId: string) =>
        (
          await db.secret.findMany({
            where: await injectableSecretWhere({ id: agentId }, VAULT, ORG),
            select: { id: true },
          })
        )
          .map((s) => s.id)
          .sort();
      expect(await idsFor(ON)).toEqual([SECRET]);
      expect(await idsFor(NONE)).toEqual([]);
      expect(await idsFor(MISMATCH)).toEqual([]);
      expect(await idsFor(FOREIGN)).toEqual([]);
    });
  },
);

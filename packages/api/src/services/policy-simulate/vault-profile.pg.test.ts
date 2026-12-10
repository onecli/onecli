import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * How the API's readers resolve a vault's profile for its agent sessions,
 * on REAL PostgreSQL: the twin of the gateway's join at connect.
 *
 *   - a vault with its link resolves to its profile's id;
 *   - a vault with no link has no access, and so does one whose link is
 *     gone, and one asked about from another organization (fail closed);
 *   - the database refuses a link to another organization's profile, so
 *     that broken state cannot be stored;
 *   - the injectable-secrets reader injects a vault permission for a
 *     session on the vault, and nothing once the link is gone.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;

const P = "s7prof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const NO_LINK = `${P}vault-no-link`;
const SECRET = `${P}secret`;
const OTHER_SECRET = `${P}secret-other`;

const ORGS = [ORG, OTHER_ORG];

const reset = async () => {
  const vaults = { in: [VAULT, VAULT_2, NO_LINK] };
  await db.policyRuleV2.deleteMany({ where: { workspaceId: vaults } });
  await db.secret.deleteMany({ where: { workspaceId: vaults } });
  await db.workspace.deleteMany({ where: { id: vaults } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
};

describe.skipIf(!PROOF_URL)(
  "a vault's profile, as the readers resolve it (real PostgreSQL)",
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
      // A vault row with no profile and no link.
      await db.workspace.create({
        data: {
          id: NO_LINK,
          name: NO_LINK,
          slug: NO_LINK,
          organizationId: ORG,
        },
      });
      const linkOf = async (vaultId: string) =>
        (await db.accessProfileVault.findFirstOrThrow({ where: { vaultId } }))
          .profileId;
      profile = await linkOf(VAULT);
      profile2 = await linkOf(VAULT_2);
      foreignProfile = (
        await db.accessProfile.create({ data: { organizationId: OTHER_ORG } })
      ).id;
      for (const id of [SECRET, OTHER_SECRET]) {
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

    it("resolves the profile, no link, and every way a link fails", async () => {
      const { vaultProfileOf, NO_ACCESS_PROFILE } =
        await import("./principal-set");
      expect(await vaultProfileOf(VAULT, ORG)).toBe(profile);
      // Each vault its own profile, never another vault's.
      expect(await vaultProfileOf(VAULT_2, ORG)).toBe(profile2);
      expect(profile2).not.toBe(profile);
      expect(await vaultProfileOf(NO_LINK, ORG)).toBe(NO_ACCESS_PROFILE);
      // Asked from another organization: no access.
      expect(await vaultProfileOf(VAULT, OTHER_ORG)).toBe(NO_ACCESS_PROFILE);
      // The vault link gone: the same vault now reads as having no access.
      await db.accessProfileVault.deleteMany({ where: { profileId: profile } });
      expect(await vaultProfileOf(VAULT, ORG)).toBe(NO_ACCESS_PROFILE);
    });

    it("the database refuses a link to another organization's profile, or under another organization", async () => {
      // A profile of another organization on this organization's vault.
      await expect(
        db.accessProfileVault.create({
          data: {
            profileId: foreignProfile,
            vaultId: NO_LINK,
            organizationId: ORG,
          },
        }),
      ).rejects.toThrow(/access_profile_vaults_profile_in_org_fkey/);
      // The same pair, written under the other organization.
      await expect(
        db.accessProfileVault.create({
          data: {
            profileId: foreignProfile,
            vaultId: NO_LINK,
            organizationId: OTHER_ORG,
          },
        }),
      ).rejects.toThrow(/access_profile_vaults_vault_in_org_fkey/);
      const { vaultProfileOf, NO_ACCESS_PROFILE } =
        await import("./principal-set");
      expect(await vaultProfileOf(NO_LINK, ORG)).toBe(NO_ACCESS_PROFILE);
    });

    it("injects the vault permission and nothing else, and nothing once the link is gone", async () => {
      const perm = await import("../permission-service");
      const policy = await import("../policy-service");
      const scopeBase = { scope: "workspace" as const, workspaceId: VAULT };
      await db.$transaction(async (tx) => {
        await policy.lockScope(tx, scopeBase);
        await perm.writeServicePermissionsInTx(
          tx,
          ORG,
          VAULT,
          { table: "secret", id: SECRET },
          { service: "allow", tools: [] },
          null,
        );
        await policy.publishDraftInTx(tx, scopeBase, null);
      });
      const { injectableSecretWhere } = await import("../injectable-secrets");
      const idsFor = async (vaultId: string, organizationId = ORG) =>
        (
          await db.secret.findMany({
            where: await injectableSecretWhere(vaultId, organizationId),
            select: { id: true },
          })
        )
          .map((s) => s.id)
          .sort();
      // The secret with no permission stays out.
      expect(await idsFor(VAULT)).toEqual([SECRET]);
      // Another vault, a vault with no link, another organization: nothing.
      expect(await idsFor(VAULT_2)).toEqual([]);
      expect(await idsFor(NO_LINK)).toEqual([]);
      expect(await idsFor(VAULT, OTHER_ORG)).toEqual([]);
      // The link gone: the permission's rule names a profile no vault has.
      await db.accessProfileVault.deleteMany({ where: { vaultId: VAULT } });
      expect(await idsFor(VAULT)).toEqual([]);
    });
  },
);

import { db } from "@onecli/db";
import { ServiceError } from "./errors";

/**
 * The vaults an organization rule names, for `/v2/org/rules`. A rule names
 * a vault through the vault's access profile (`policy_rule_identities.
 * access_profile_id`). The profile stays hidden: `/v2` speaks of vaults only, and
 * this module is where the two meet.
 *
 * Both reads are fenced by the organization in the query itself.
 */

/** Said for an unknown vault and another organization's alike: no leak. */
export const FOREIGN_VAULT_MESSAGE =
  "A referenced identity does not belong to this organization.";

/**
 * The profile of each vault id, in the order given. Every id must be a
 * vault of this organization: one that is not (unknown, or another
 * organization's) refuses the whole write with the message every other
 * identity reference uses.
 */
export const profileIdsOfVaults = async (
  organizationId: string,
  vaultIds: string[],
): Promise<string[]> => {
  const unique = [...new Set(vaultIds)];
  if (unique.length === 0) return [];
  const links = await db.accessProfileVault.findMany({
    where: { vaultId: { in: unique }, organizationId },
    select: { vaultId: true, profileId: true },
  });
  if (links.length !== unique.length) {
    throw new ServiceError("UNPROCESSABLE", FOREIGN_VAULT_MESSAGE);
  }
  const byVault = new Map(links.map((l) => [l.vaultId, l.profileId]));
  return unique.map((id) => {
    const profileId = byVault.get(id);
    if (!profileId)
      throw new ServiceError("UNPROCESSABLE", FOREIGN_VAULT_MESSAGE);
    return profileId;
  });
};

/**
 * The vault ids each rule names, by rule id, each list sorted by vault id
 * so an answer never changes order between reads. Only rules of this
 * organization, and only vaults linked in it, are read.
 */
export const vaultIdsOfRules = async (
  organizationId: string,
  ruleIds: string[],
): Promise<Map<string, string[]>> => {
  const out = new Map<string, string[]>();
  if (ruleIds.length === 0) return out;
  const rows = await db.policyRuleIdentity.findMany({
    where: {
      ruleId: { in: ruleIds },
      rule: { scope: "organization", organizationId },
      profileId: { not: null },
      profile: { organizationId, vault: { organizationId } },
    },
    select: { ruleId: true, profile: { select: { vault: true } } },
  });
  for (const row of rows) {
    const vaultId = row.profile?.vault?.vaultId;
    if (!vaultId) continue;
    out.set(row.ruleId, [...(out.get(row.ruleId) ?? []), vaultId]);
  }
  for (const ids of out.values()) ids.sort();
  return out;
};

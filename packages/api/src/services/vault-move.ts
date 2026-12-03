import { db } from "@onecli/db";

/**
 * The vault data move, its first part: the read-only check of the links'
 * organizations.
 *
 * A vault link (`access_profile_vaults`) and an agent's profile row
 * (`access_profile_agents`) each carry an `organization_id`, and the database ties
 * it to both ends' organization with composite foreign keys (migration
 * `link_ends_in_org`). Adding those keys fails on any row that breaks the
 * rule, so this check runs first, against a copy of the data, and lists
 * every such row before the migration is deployed. Ids only, no names.
 */

type Client = Pick<typeof db, "$queryRaw">;

/** A link or agent row whose organization differs from one of its ends. */
export interface LinkMismatch {
  /** `vault_link`: an `access_profile_vaults` row; `agent_profile`: an
   * `access_profile_agents` row. */
  kind: "vault_link" | "agent_profile";
  /** The row's own key: `access_profile_id:vault_id` for a link, the agent id for
   * an agent row. */
  id: string;
  /** Which end is in another organization. */
  end: "vault" | "profile";
}

/**
 * Every link and agent profile row whose `organization_id` is not its
 * ends' organization. Read-only, reads every organization (it is the
 * operator's check of the whole database, not a request's read).
 */
export const linkMismatches = async (
  client: Client = db,
): Promise<LinkMismatch[]> => {
  const rows = await client.$queryRaw<LinkMismatch[]>`
    SELECT 'vault_link' AS kind, l.access_profile_id || ':' || l.vault_id AS id, 'vault' AS "end"
      FROM access_profile_vaults l JOIN vaults w ON w.id = l.vault_id
     WHERE w.organization_id <> l.organization_id
    UNION ALL
    SELECT 'vault_link', l.access_profile_id || ':' || l.vault_id, 'profile'
      FROM access_profile_vaults l JOIN access_profiles p ON p.id = l.access_profile_id
     WHERE p.organization_id <> l.organization_id
    UNION ALL
    SELECT 'agent_profile', a.agent_id, 'profile'
      FROM access_profile_agents a JOIN access_profiles p ON p.id = a.access_profile_id
     WHERE p.organization_id <> a.organization_id
    ORDER BY 1, 2, 3`;
  return rows;
};

/** One line per mismatch, ids only, in a stable order. */
export const formatLinkMismatches = (rows: LinkMismatch[]): string[] =>
  rows.map((r) => `link mismatch: ${r.kind} ${r.id} (${r.end} end)`);

/**
 * The agents of `organizationIds` whose vault (`agents.vault_id`) is
 * not the vault their profile is linked to (the column keeps meaning
 * the vault, and the two must agree). Ids only, sorted. An
 * agent with no profile row is not checked: it has no profile vault.
 */
export const agentVaultMismatches = async (
  client: Pick<typeof db, "agentProfile">,
  organizationIds: string[],
): Promise<string[]> => {
  const rows = await client.agentProfile.findMany({
    where: { organizationId: { in: organizationIds } },
    select: {
      agentId: true,
      agent: { select: { workspaceId: true } },
      profile: { select: { vault: { select: { vaultId: true } } } },
    },
  });
  return rows
    .filter((r) => r.profile.vault?.vaultId !== r.agent.workspaceId)
    .map((r) => r.agentId)
    .sort();
};

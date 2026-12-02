import { db, Prisma } from "@onecli/db";
import { LAST_SEEN_WINDOW_MS } from "../lib/agent-activity";
import { getSharedVaultCount } from "../providers/hooks/shared-vault-count";
import { usableVaultsWhere, type VaultCaller } from "./vault-service";

/**
 * The Overview's counts: totals of exactly what `/v2/vaults` and
 * `/v2/agents` would list for the caller, and of the live items in those
 * vaults. Counted, never paged. The fence is the same `usableVaultsWhere`
 * the lists use, so a count can never name a vault, an item or an agent
 * the caller could not list.
 */
export interface OverviewCounts {
  /** The vaults the caller can use. */
  vaults: number;
  /** Of those, the ones more than one person may use, as the build counts
   *  them. 0 on a build with no sharing. */
  sharedVaults: number;
  /** Live items (keys and apps) in those vaults. Deleted items are not
   *  counted. */
  items: number;
  /** How many of those vaults hold at least one live item. */
  itemVaults: number;
  /** The agents on those vaults. */
  agents: number;
  /** Of those, the ones `/v2/agents` lists with no `lastSeenAt`: no
   *  request inside the last-seen window. Shown as "not connected yet". */
  agentsNeverSeen: number;
}

export const readOverviewCounts = async (
  caller: VaultCaller,
  now: Date = new Date(),
): Promise<OverviewCounts> => {
  const usable = await usableVaultsWhere(caller);
  const vaultRows = await db.workspace.findMany({
    where: usable,
    select: { id: true },
  });
  const vaultIds = vaultRows.map((row) => row.id);
  if (vaultIds.length === 0) {
    return {
      vaults: 0,
      sharedVaults: 0,
      items: 0,
      itemVaults: 0,
      agents: 0,
      agentsNeverSeen: 0,
    };
  }
  const itemWhere = {
    deletedAt: null,
    scope: "workspace",
    workspaceId: { in: vaultIds },
    workspace: { organizationId: caller.organizationId },
  };
  const agentWhere = {
    workspaceId: { in: vaultIds },
    workspace: { organizationId: caller.organizationId },
  };
  const [secrets, connections, agents, neverSeen] = await Promise.all([
    db.secret.groupBy({
      by: ["workspaceId"],
      where: itemWhere,
      _count: { _all: true },
    }),
    db.appConnection.groupBy({
      by: ["workspaceId"],
      where: itemWhere,
      _count: { _all: true },
    }),
    db.agent.count({ where: agentWhere }),
    // The list's `lastSeenAt` rule: the agent's newest request on these
    // vaults inside the window. Every value is bound.
    db.$queryRaw<{ count: bigint }[]>(Prisma.sql`
      SELECT count(*) AS count
      FROM agents a
      JOIN vaults w ON w.id = a.vault_id
      WHERE a.vault_id IN (${Prisma.join(vaultIds)})
        AND w.organization_id = ${caller.organizationId}
        AND NOT EXISTS (
          SELECT 1 FROM request_logs r
          WHERE r.agent_id = a.id
            AND r.vault_id IN (${Prisma.join(vaultIds)})
            AND r.created_at >= ${new Date(now.getTime() - LAST_SEEN_WINDOW_MS).toISOString().slice(0, 23)}::timestamp
        )
    `),
  ]);
  const withItems = new Set<string>();
  let items = 0;
  for (const row of [...secrets, ...connections]) {
    items += row._count._all;
    if (row.workspaceId && row._count._all > 0) withItems.add(row.workspaceId);
  }
  // Who else may use a vault is the build's to say: none without it.
  const sharedVaults = await getSharedVaultCount()(vaultIds);
  return {
    vaults: vaultIds.length,
    sharedVaults,
    items,
    itemVaults: withItems.size,
    agents,
    agentsNeverSeen: Number(neverSeen[0]?.count ?? 0),
  };
};

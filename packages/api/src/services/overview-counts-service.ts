import { db } from "@onecli/db";
import { getSharedVaultCount } from "../providers/hooks/shared-vault-count";
import { usableVaultsWhere, type VaultCaller } from "./vault-service";
import { liveSessionWhere } from "./agent-session-live";

/**
 * The Overview's counts: totals of exactly what `/v2/vaults` and
 * `/v2/agent-sessions?status=live` would list for the caller, and of the
 * live services in those
 * vaults. Counted, never paged. The fence is the same `usableVaultsWhere`
 * the lists use, so a count can never name a vault, a service or an agent
 * session the caller could not list.
 */
export interface OverviewCounts {
  /** The vaults the caller can use. */
  vaults: number;
  /** Of those, the ones more than one person may use, as the build counts
   *  them. 0 on a build with no sharing. */
  sharedVaults: number;
  /** Live services (keys and apps) in those vaults. Deleted services are not
   *  counted. */
  services: number;
  /** How many of those vaults hold at least one live service. */
  serviceVaults: number;
  /** The live agent sessions on those vaults, as `/v2/agent-sessions`
   *  lists them with `status=live`. */
  sessions: number;
}

export const readOverviewCounts = async (
  caller: VaultCaller,
  now: Date = new Date(),
): Promise<OverviewCounts> => {
  const usable = await usableVaultsWhere(caller);
  // Ids only, of every vault the caller can use. An organization has no
  // ceiling on its vaults, so this list has none: one short id a vault, and
  // only the build's shared count is handed it (which reads it in pieces).
  const vaultRows = await db.workspace.findMany({
    where: usable,
    select: { id: true },
  });
  const vaultIds = vaultRows.map((row) => row.id);
  if (vaultIds.length === 0) {
    return {
      vaults: 0,
      sharedVaults: 0,
      services: 0,
      serviceVaults: 0,
      sessions: 0,
    };
  }
  // The same fence as a relation, not the ids again: the database joins
  // the vaults, and no query carries a list as long as the organization.
  const serviceWhere = {
    deletedAt: null,
    scope: "workspace",
    workspace: usable,
  };
  const [secrets, connections, sessions] = await Promise.all([
    db.secret.groupBy({
      by: ["workspaceId"],
      where: serviceWhere,
      _count: { _all: true },
    }),
    db.appConnection.groupBy({
      by: ["workspaceId"],
      where: serviceWhere,
      _count: { _all: true },
    }),
    db.agentSession.count({
      where: {
        vault: usable,
        organizationId: caller.organizationId,
        ...liveSessionWhere(now),
      },
    }),
  ]);
  const withServices = new Set<string>();
  let services = 0;
  for (const row of [...secrets, ...connections]) {
    services += row._count._all;
    if (row.workspaceId && row._count._all > 0)
      withServices.add(row.workspaceId);
  }
  // Who else may use a vault is the build's to say: none without it.
  const sharedVaults = await getSharedVaultCount()(vaultIds);
  return {
    vaults: vaultIds.length,
    sharedVaults,
    services,
    serviceVaults: withServices.size,
    sessions,
  };
};

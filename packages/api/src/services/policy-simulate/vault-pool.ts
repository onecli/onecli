import { db } from "@onecli/db";
import { getItemLinkHooks } from "../../providers/hooks/item-link-hooks";

/**
 * What an agent on its vault's profile may draw on, as the gateway loads
 * it (`db::within_vault`): the vault's own secrets and
 * connections, and the organization's items shared with the vault. Every
 * reflection reads its vault-only pool from here, so they all keep the
 * same rows the gateway keeps.
 */

/** The organization items shared with one vault, by table. */
export interface SharedItems {
  secretIds: string[];
  connectionIds: string[];
}

/** The organization's items this vault may use, as the build's item link
 * hook answers. A build without the hook shares none. */
export const sharedWithVault = async (
  organizationId: string,
  vaultId: string,
): Promise<SharedItems> => {
  const hooks = getItemLinkHooks();
  const [secretIds, connectionIds] = await Promise.all([
    hooks.linkedItemIds(db, { organizationId, vaultId, table: "secret" }),
    hooks.linkedItemIds(db, { organizationId, vaultId, table: "connection" }),
  ]);
  return { secretIds, connectionIds };
};

export interface VaultPool {
  /** The vault's own secrets and the organization's shared with it. */
  secretIds: Set<string>;
  /** The vault's own connections and the organization's shared with it. */
  connectionIds: Set<string>;
  /** Only the organization's items shared with the vault: what an
   * organization-level rule may still reach. */
  shared: SharedItems;
}

/**
 * The vault-only pool. Any status and no `connected` filter, as the
 * providers and hosts it is matched against. The shared ids are matched
 * against rows already fenced to this organization, so an id the hook
 * names outside it reaches nothing.
 */
export const loadVaultPool = async (
  organizationId: string,
  vaultId: string,
): Promise<VaultPool> => {
  const [secrets, connections, shared] = await Promise.all([
    db.secret.findMany({
      where: { deletedAt: null, workspaceId: vaultId },
      select: { id: true },
    }),
    db.appConnection.findMany({
      where: { deletedAt: null, workspaceId: vaultId },
      select: { id: true },
    }),
    sharedWithVault(organizationId, vaultId),
  ]);
  return {
    secretIds: new Set([...secrets.map((s) => s.id), ...shared.secretIds]),
    connectionIds: new Set([
      ...connections.map((c) => c.id),
      ...shared.connectionIds,
    ]),
    shared,
  };
};

/** No vault: nothing to draw on. The agent-less baseline uses it. */
export const EMPTY_VAULT_POOL: VaultPool = {
  secretIds: new Set(),
  connectionIds: new Set(),
  shared: { secretIds: [], connectionIds: [] },
};

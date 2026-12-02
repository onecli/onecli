import type { Prisma } from "@onecli/db";

/** One row copied to a new vault: the row it came from, the new row, and
 * the vault that holds the new row. */
export interface VaultAccessCopy {
  sourceId: string;
  targetId: string;
  vaultId: string;
}

/** One of the organization's items to give to one vault. `vaultId` is
 * always a vault: there is no way to ask for every vault at once. */
export interface ItemLinkRequest {
  kind: "secret" | "app_connection";
  itemId: string;
  vaultId: string;
}

/** What became of one request: the row that gives the vault the item, and
 * whether this call wrote it or it was there already. */
export interface ItemLinkResult extends ItemLinkRequest {
  linkId: string;
  written: boolean;
}

/**
 * The rows that say who a workspace was given to could not be locked in
 * time: someone is changing them. The move gives up on this organization,
 * writes nothing, and the next run takes it.
 */
export class VaultAccessBusyError extends Error {
  constructor(
    readonly workspaceId: string,
    /** What ended the wait: the move's own limit, or the database
     * ending one of two transactions that waited on each other. */
    readonly endedBy: "lock timeout" | "deadlock",
  ) {
    super("the rows that give people this workspace are in use");
  }
}

/**
 * What a build adds to the vault data move. The shared move never names a
 * table that only some builds have. The build names it here, and a build
 * without it leaves the default.
 *
 * A plain holder rather than an edition slot: both editions read the same
 * default when the build passes nothing, and the move must never fail
 * loudly for a hook it can do without.
 */
export interface VaultMoveHooks {
  /** The table behind the record kind `vault_access`, or null when this
   * build has none. */
  vaultAccessTable: string | null;
  /**
   * Called once for a workspace the move splits, inside the
   * organization's transaction: gives each new vault a copy of every row
   * that gives a person or a group the workspace, and returns what it
   * wrote. Held to the organization in every query. Throws
   * `VaultAccessBusyError` when it cannot lock the rows in time. Absent
   * or null when this build writes no such rows.
   */
  copyVaultAccess?:
    | ((
        tx: Prisma.TransactionClient,
        organizationId: string,
        fromVaultId: string,
        toVaultIds: readonly string[],
      ) => Promise<VaultAccessCopy[]>)
    | null;
  /**
   * Gives each named vault the named item of the organization, where the
   * item is, with nothing copied. Called inside the organization's
   * transaction. Checks that every vault and every item is the
   * organization's own, and that each item is held by the organization
   * and not by a vault, before it writes. Writes no row that is there
   * already. Absent or null when this build cannot give a vault such an
   * item.
   */
  linkItems?:
    | ((
        tx: Prisma.TransactionClient,
        organizationId: string,
        requests: readonly ItemLinkRequest[],
      ) => Promise<ItemLinkResult[]>)
    | null;
}

const noVaultMoveHooks: VaultMoveHooks = { vaultAccessTable: null };

let current: VaultMoveHooks = noVaultMoveHooks;

/** Installed by `ensureEditionDefaults`, and by tests. `null` resets. */
export const initVaultMoveHooks = (hooks: VaultMoveHooks | null): void => {
  current = hooks ?? noVaultMoveHooks;
};

export const getVaultMoveHooks = (): VaultMoveHooks => current;

import type { Vault } from "@/lib/api/v2-vaults";

/** The oldest vault the person made, or undefined with none. */
export const oldestOwnVault = (vaults: readonly Vault[]): string | undefined =>
  vaults
    .filter((vault) => vault.createdByYou)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]?.id;

/** The vault a pick starts on: the oldest one the person made, else the
 *  first they can use. Empty with none. */
export const firstVaultPick = (vaults: readonly Vault[]): string =>
  oldestOwnVault(vaults) ?? vaults[0]?.id ?? "";

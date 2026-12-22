import type { ClaimVault, ClaimedAs } from "@/lib/api/v2-signups";
import type { Vault } from "@/lib/api/v2-vaults";
import { oldestOwnVault } from "@/lib/connect/vault-pick";

/** The vault field's value for "New vault for <agent>". */
export const NEW_VAULT = "new";

/** The vaults the agent may be claimed into: any the person can use for a
 *  device, only those they manage for a machine. */
export const claimableVaults = (
  vaults: readonly Vault[],
  as: ClaimedAs,
): Vault[] =>
  as === "machine" ? vaults.filter((vault) => vault.canManage) : [...vaults];

/** What the field starts on: the oldest vault the person made, else a new
 *  one. */
const defaultVaultPick = (vaults: readonly Vault[]): string =>
  oldestOwnVault(vaults) ?? NEW_VAULT;

/** The person's pick while it is still on offer (a switch to a machine
 *  takes the vaults they only use away), else the default. The default is
 *  chosen from `firstShown`, the first page's vaults on offer, so it stays
 *  put while later pages come in. */
export const vaultPick = (
  vaults: readonly Vault[],
  picked: string | null,
  firstShown: readonly Vault[],
): string =>
  picked === NEW_VAULT || vaults.some((vault) => vault.id === picked)
    ? (picked ?? NEW_VAULT)
    : defaultVaultPick(firstShown);

/** The field's value as the claim's body says it. */
export const claimVaultOf = (pick: string): ClaimVault =>
  pick === NEW_VAULT ? { new: true } : { id: pick };

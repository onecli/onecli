/**
 * How many of the given vaults more than one person may use: the Overview's
 * "N shared". Handed the vault ids the caller was already fenced to, and
 * nothing wider. A plain holder: with no build answer every vault is one
 * person's, so none is shared.
 */
export type SharedVaultCount = (vaultIds: readonly string[]) => Promise<number>;

const noneShared: SharedVaultCount = async () => 0;

let current: SharedVaultCount = noneShared;

/** Installed by `ensureEditionDefaults`, and by tests. `null` resets. */
export const initSharedVaultCount = (hook: SharedVaultCount | null): void => {
  current = hook ?? noneShared;
};

export const getSharedVaultCount = (): SharedVaultCount => current;

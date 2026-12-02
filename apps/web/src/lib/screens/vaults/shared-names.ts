/**
 * Vault names may repeat. Where two vaults in one answer
 * share a name, each shows its slug as a second line so a person can tell
 * them apart. Names are compared as a person reads them: trimmed, any case.
 * A vault with no slug shows no second line.
 */
const key = (name: string): string => name.trim().toLocaleLowerCase();

/** The ids of the vaults whose name another vault in `vaults` shares. */
export const sharedNameIds = (
  vaults: readonly { id: string; name: string }[],
): Set<string> => {
  const counts = new Map<string, number>();
  for (const vault of vaults) {
    counts.set(key(vault.name), (counts.get(key(vault.name)) ?? 0) + 1);
  }
  return new Set(
    vaults
      .filter((vault) => (counts.get(key(vault.name)) ?? 0) > 1)
      .map((vault) => vault.id),
  );
};

/** The second line for a vault, or null when none is shown. */
export const vaultSecondLine = (
  vault: { id: string; slug: string | null },
  shared: ReadonlySet<string>,
): string | null =>
  shared.has(vault.id) && vault.slug !== null && vault.slug !== ""
    ? vault.slug
    : null;

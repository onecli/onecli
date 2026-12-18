/**
 * The colours of a vault's default tile (its letter on a colour, when it
 * has no image). One is picked when the vault is made and kept from then
 * on. No green: green is the profile picture's and the "allowed" result's.
 * The names only: what each looks like is the dashboard's to say.
 */
export const VAULT_COLORS = [
  "navy",
  "steel",
  "plum",
  "wine",
  "clay",
  "ink",
] as const;
export type VaultColor = (typeof VAULT_COLORS)[number];

const isVaultColor = (value: unknown): value is VaultColor =>
  VAULT_COLORS.some((color) => color === value);

/** A stored colour, or the first of the six for a row with none (or
 *  with a name that is no longer one of them). */
export const vaultColorOf = (stored: string | null | undefined): VaultColor =>
  isVaultColor(stored) ? stored : VAULT_COLORS[0];

/**
 * The colour for the next vault of an organization: the one its vaults use
 * least, the earlier of the six on a tie. So an organization's first
 * six vaults all differ, and a colour freed by a deleted vault is the
 * next one given.
 */
export const nextVaultColor = (
  used: Iterable<string | null | undefined>,
): VaultColor => {
  const counts = new Map<VaultColor, number>(
    VAULT_COLORS.map((color) => [color, 0]),
  );
  for (const color of used) {
    if (isVaultColor(color)) counts.set(color, (counts.get(color) ?? 0) + 1);
  }
  let best: VaultColor = VAULT_COLORS[0];
  for (const color of VAULT_COLORS) {
    if ((counts.get(color) ?? 0) < (counts.get(best) ?? 0)) best = color;
  }
  return best;
};

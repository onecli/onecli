/** The most names tried before giving up. */
const MAX_NAME_TRIES = 20;

/**
 * The first of `base`, `base (2)`, `base (3)`, ... that is not taken, each
 * cut to fit `maxLength`. Null when every try is taken. The name of a
 * device, a machine, or a vault made for an agent. (A service is named
 * `base 2`, by `firstFreeName`.)
 */
export const firstUntakenName = async (
  base: string,
  maxLength: number,
  isTaken: (name: string) => Promise<boolean>,
): Promise<string | null> => {
  for (let n = 1; n <= MAX_NAME_TRIES; n++) {
    const number = n === 1 ? "" : ` (${String(n)})`;
    const cut = base.slice(0, maxLength - number.length);
    const name = `${cut.trimEnd()}${number}`;
    if (!(await isTaken(name))) return name;
  }
  return null;
};

/**
 * Picks a name for a service: `base`, else `base 2`, `base 3` and so on,
 * the first that is not `taken`. `taken` holds the names already in use, read
 * under the lock the create holds, so two creates cannot pick the same one.
 */
export const firstFreeName = (
  base: string,
  taken: Pick<ReadonlySet<string>, "has">,
): string => {
  if (!taken.has(base)) return base;
  // Ends: the names in use are finite, so some number is free.
  for (let n = 2; ; n += 1) {
    const name = `${base} ${n}`;
    if (!taken.has(name)) return name;
  }
};

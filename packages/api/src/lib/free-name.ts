/** The most names tried before giving up. */
const MAX_NAME_TRIES = 20;

/**
 * The first of `base`, `base (2)`, `base (3)`, ... that is not taken, each
 * cut to fit `maxLength`. Null when every try is taken. The name of a
 * device, a machine, or a vault made for an agent. (A service sent without
 * a name is named `base 2` by `services/free-name.ts`.)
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

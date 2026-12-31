/**
 * The words a screen reader says for the bell, from the count. `more`: the
 * count is of first pages and the API has further ones, so it is said as
 * "50+".
 */
export const waitingLabel = (count: number, more = false): string =>
  more
    ? `${count}+ requests waiting on you`
    : count === 0
      ? "No requests waiting on you"
      : count === 1
        ? "1 request waiting on you"
        : `${count} requests waiting on you`;

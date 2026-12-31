/**
 * How long a waiting request has left, in words. The bell's list and the
 * approve page say the same thing. It only draws: whether a request is over
 * is the gateway's list to say, never this device's clock.
 */

/** The time line once the count is spent and the request is still listed.
 *  The device's clock may be ahead: the request waits until a read says
 *  otherwise, and keeps its answers. */
export const ABOUT_TO_RUN_OUT = "About to run out";

const SECOND_MS = 1_000;

/** Whether a time the API sent reads as one. A request whose end does not
 *  is not counted down. */
export const readsAsTime = (iso: string | null): iso is string =>
  iso !== null && !Number.isNaN(Date.parse(iso));

/**
 * The whole seconds to draw for a request at `now`, counted up so the last
 * second reads "1 s left". It only draws: it never decides that a request
 * is over, which is the gateway's list to say. 0: the count is spent by
 * this device's clock. `expiresAt` reads as a time (`readsAsTime`).
 *
 * Never more than the hold's own length (`expiresAt - createdAt`, when
 * `createdAt` reads as a time): a device whose clock runs slow would
 * otherwise show more time than a request is ever held for.
 */
export const secondsLeft = (
  expiresAt: string,
  createdAt: string | null,
  now: number,
): number => {
  const at = Date.parse(expiresAt);
  const hold = readsAsTime(createdAt) ? at - Date.parse(createdAt) : 0;
  // A start at or after the end caps nothing.
  const left = hold > 0 ? Math.min(at - now, hold) : at - now;
  return Math.max(0, Math.ceil(left / SECOND_MS));
};

/** "2 min left", then "41 s left" under a minute, and "About to run out"
 *  for a count that is spent. Whole minutes, never rounded up, so the line
 *  does not tick beside what the person is reading. */
export const timeLeftWords = (seconds: number): string => {
  if (seconds <= 0) return ABOUT_TO_RUN_OUT;
  const minutes = Math.floor(seconds / 60);
  return minutes > 0
    ? `${String(minutes)} min left`
    : `${String(seconds)} s left`;
};

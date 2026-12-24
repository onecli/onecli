import { readChanges, type ChangeNotice } from "@/lib/api/v2-changes";
import { V2ApiError } from "@/lib/api/v2-client";
import { isRefused } from "@/lib/screens/refusals";

/**
 * Keeps one organization's change stream open: connect, read, connect
 * again. The server ends every stream after a few minutes, so reopening is
 * the normal case, and the sign-in is checked again each time.
 *
 * It never throws and never tells the screen anything: with no stream the
 * dashboard reads as it did before there was one.
 */

/** How long after a good stream ended the next one is opened. */
export const REOPEN_MS = 1_000;
/** The longest wait after streams that keep failing. It doubles to here. */
export const REOPEN_MAX_MS = 30_000;
/**
 * A stream that stayed open this long was a good one, however it ended.
 * One that ended sooner counts as a failure, also when the server closed
 * it in good order: something on the way is cutting it short.
 */
export const GOOD_STREAM_MS = 30_000;

export interface WatchChanges {
  organizationId: string;
  onNotice: (notice: ChangeNotice) => void;
  /** Aborting it ends the watch. */
  signal: AbortSignal;
}

/** The seconds a refusal asked to wait, as milliseconds. */
const askedWait = (error: unknown): number =>
  error instanceof V2ApiError && error.retryAfterSeconds !== null
    ? error.retryAfterSeconds * 1_000
    : 0;

/**
 * How long to wait before the next stream. After a good one, a second.
 * After `failures` bad ones in a row, twice as long each time up to the
 * longest wait, and somewhere in its upper half: tabs that lost their
 * streams together do not all come back together.
 */
const waitBefore = (failures: number): number => {
  if (failures === 0) return REOPEN_MS;
  const longest = Math.min(REOPEN_MAX_MS, REOPEN_MS * 2 ** failures);
  return longest / 2 + Math.random() * (longest / 2);
};

/** Waits, or less: an abort ends the wait at once. */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

export const watchChanges = async ({
  organizationId,
  onNotice,
  signal,
}: WatchChanges): Promise<void> => {
  let failures = 0;
  while (!signal.aborted) {
    const startedAt = Date.now();
    let asked = 0;
    try {
      await readChanges(organizationId, signal, onNotice);
    } catch (error) {
      // Not signed in, not a member, or a server with no such route.
      if (signal.aborted || isRefused(error)) return;
      asked = askedWait(error);
    }
    failures = Date.now() - startedAt >= GOOD_STREAM_MS ? 0 : failures + 1;
    await sleep(Math.max(asked, waitBefore(failures)), signal);
  }
};

// Asking a provider what stored credentials may do (`KeyGrant.read`), with the
// two rules every such question keeps whatever the app's own code does:
// it never throws, and it never waits for ever. Used when a key connects
// and when its permissions are read again.

import type { KeyGrant } from "./types";

/** Longer than any one app's own limits together: AWS says whose key it is
 *  in up to ten seconds, and what it may do in up to six. */
const GRANT_WAIT_MS = 20_000;

/**
 * The provider's answer, or null when it gave none: the question threw (as
 * it began or later), did not end in time, or answered something that is
 * not a list of strings. Whatever was thrown is dropped whole, since an
 * error of a call made with a key can carry the key.
 */
export const askGrant = async (
  read: KeyGrant["read"],
  credentials: Record<string, unknown>,
  waitMs: number = GRANT_WAIT_MS,
): Promise<string[] | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer: unknown = await Promise.race([
      // Inside a promise, so a throw before the first await is caught too.
      Promise.resolve().then(() => read(credentials)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), waitMs);
      }),
    ]);
    return Array.isArray(answer) &&
      answer.every((entry) => typeof entry === "string")
      ? answer
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

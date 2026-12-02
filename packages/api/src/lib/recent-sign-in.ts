import type { AuthContext } from "../providers/types";
import { getSessionFreshness } from "../providers/session-freshness";

/** How long a "confirm it's you" counts: 10 minutes. */
export const RECENT_SIGN_IN_SECONDS = 600;

export type RecentSignInResult =
  | { ok: true }
  | { ok: false; reason: "key" | "reauthentication_required" };

/**
 * Whether the caller is a person in a browser who confirmed it's them in
 * the last `maxAgeSeconds`. A call made with any key never passes, so a key
 * can never make a key or approve a sign-up.
 */
export const requireRecentSignIn = async (
  auth: Pick<AuthContext, "scope">,
  request: Request,
  maxAgeSeconds: number = RECENT_SIGN_IN_SECONDS,
  now: Date = new Date(),
): Promise<RecentSignInResult> => {
  if (auth.scope !== "session") return { ok: false, reason: "key" };
  const at = await getSessionFreshness().lastConfirmedAt(request);
  if (!at) return { ok: false, reason: "reauthentication_required" };
  const age = now.getTime() - at.getTime();
  // A time in the future is a clock problem, not a fresh sign-in.
  if (age < 0 || age > maxAgeSeconds * 1000) {
    return { ok: false, reason: "reauthentication_required" };
  }
  return { ok: true };
};

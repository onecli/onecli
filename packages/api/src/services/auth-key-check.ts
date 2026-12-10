import { parseCredential } from "../lib/credentials";
import { getAuthKeyFailureLimit } from "../providers/auth-key-failure-limit";
import { authKeyStanding } from "./identity-auth";
import type { AuthKeyStanding } from "./identity-auth";

/**
 * The one door an auth key (`oc_auth_...`) comes in by, on every route:
 * the routes an identity may call, and the routes for a person, which tell
 * a good auth key (403) from a bad one (401) and so are a place to guess
 * at keys too. Where the build counts failed tries, an address that failed
 * too often is refused here before the key is looked up, and a try that
 * fails is counted here. A refused try is not counted, so the wait of a
 * client that keeps asking does not grow.
 */

/** What every route says to an address that failed too often. */
export const AUTH_KEY_TRIES_MESSAGE =
  "Too many failed tries from this address. Try again later.";

export type AuthKeyCheck =
  | AuthKeyStanding
  | { is: "blocked"; retryAfterSeconds: number };

/**
 * Checks a bearer as an auth key for a caller at `address`, which is read
 * only when the build counts failed tries. `null`: not an auth key, or one
 * that does not check out.
 */
export const checkAuthKey = async (
  token: string,
  address: () => string,
  now: Date = new Date(),
): Promise<AuthKeyCheck | null> => {
  if (parseCredential(token)?.kind !== "authKey") return null;
  const limit = getAuthKeyFailureLimit();
  if (!limit) return authKeyStanding(token, now);
  const from = address();
  const retryAfterSeconds = await limit.blockedFor(from);
  if (retryAfterSeconds !== null) return { is: "blocked", retryAfterSeconds };
  const standing = await authKeyStanding(token, now);
  if (!standing) await limit.failed(from);
  return standing;
};

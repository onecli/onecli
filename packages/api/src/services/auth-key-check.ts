import { parseCredential } from "../lib/credentials";
import { getAuthKeyFailureLimit } from "../providers/auth-key-failure-limit";
import { identityKeyStanding } from "./identity-auth";
import type { IdentityKeyStanding } from "./identity-auth";

/**
 * The one door an identity's key comes in by, on every route: a machine's
 * auth key (`oc_auth_...`) or a device's device key (`oc_device_...`). The
 * routes an identity may call, and the routes for a person, which tell a
 * good key from a bad one and so are a place to guess at keys too. Where
 * the build counts failed tries, an address that failed too often is
 * refused here before the key is looked up, and a try that fails is
 * counted here. A refused try is not counted, so the wait of a client that
 * keeps asking does not grow.
 */

/** What every route says to an address that failed too often. */
export const AUTH_KEY_TRIES_MESSAGE =
  "Too many failed tries from this address. Try again later.";

export type IdentityKeyCheck =
  | IdentityKeyStanding
  | { is: "blocked"; retryAfterSeconds: number };

/** A bearer and its check, made once and read again later in the request. */
export interface CheckedIdentityKey {
  token: string;
  check: IdentityKeyCheck | null;
}

/** Whether a bearer is shaped like an identity's key, of either family. */
export const isIdentityKeyToken = (token: string): boolean => {
  const kind = parseCredential(token)?.kind;
  return kind === "authKey" || kind === "device";
};

/**
 * Checks a bearer as an identity's key for a caller at `address`, which is
 * read only when the build counts failed tries. `null`: not an identity's
 * key, or one that does not check out.
 */
export const checkIdentityKey = async (
  token: string,
  address: () => string,
  now: Date = new Date(),
): Promise<IdentityKeyCheck | null> => {
  if (!isIdentityKeyToken(token)) return null;
  const limit = getAuthKeyFailureLimit();
  if (!limit) return identityKeyStanding(token, now);
  const from = address();
  const retryAfterSeconds = await limit.blockedFor(from);
  if (retryAfterSeconds !== null) return { is: "blocked", retryAfterSeconds };
  const standing = await identityKeyStanding(token, now);
  if (!standing) await limit.failed(from);
  return standing;
};

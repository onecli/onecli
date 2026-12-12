import { parseCredential } from "../lib/credentials";
import { getAuthKeyFailureLimit } from "../providers/auth-key-failure-limit";
import { identityKeyStanding } from "./identity-auth";
import type { IdentityKeyStanding } from "./identity-auth";
import type { AuthKeyRefusal } from "../providers/types";

/**
 * The one door an identity's key comes in by, on every route: a machine's
 * auth key (`oc_auth_...`) or a device's device key (`oc_device_...`). The
 * routes an identity may call, and the routes for a person, which tell a
 * good key from a bad one and so are a place to guess at keys too. Where
 * the build counts failed tries, each try is reserved here before the key
 * is looked up (refused when the address failed too often, or has too many
 * tries in flight), counted when it fails and given back otherwise. A
 * refused try is not counted, so the wait of a client that keeps asking
 * does not grow.
 */

/** What every route says to an address that failed too often. */
export const AUTH_KEY_TRIES_MESSAGE =
  "Too many failed tries from this address. Try again later.";

/**
 * What every route says to an address refused only for its tries in
 * flight: nothing failed, so it must not read as a failure.
 */
export const AUTH_KEY_BUSY_MESSAGE =
  "Too many sign-in tries at once from this address. Retry shortly.";

/** The words of a refusal, by why it was refused. */
export const authKeyRefusalMessage = (why: AuthKeyRefusal): string =>
  why === "busy" ? AUTH_KEY_BUSY_MESSAGE : AUTH_KEY_TRIES_MESSAGE;

export type IdentityKeyCheck =
  | IdentityKeyStanding
  | { is: "blocked"; retryAfterSeconds: number; why: AuthKeyRefusal };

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
  const tried = await limit.reserve(address());
  if (tried.is === "refused") {
    return {
      is: "blocked",
      retryAfterSeconds: tried.retryAfterSeconds,
      why: tried.why,
    };
  }
  let standing: IdentityKeyStanding | null;
  try {
    standing = await identityKeyStanding(token, now);
  } catch (err) {
    // Not a failed try: the lookup itself broke.
    await tried.settle({ failed: false });
    throw err;
  }
  await tried.settle({ failed: standing === null });
  return standing;
};

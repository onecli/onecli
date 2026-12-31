import { parseCredential } from "../lib/credentials";
import { getAuthKeyFailureLimit } from "../providers/auth-key-failure-limit";
import { identityKeyStanding } from "./identity-auth";
import type { IdentityKeyStanding } from "./identity-auth";
import { signupKeyStanding } from "./signup-key";
import type { SignupKeyStanding } from "./signup-key";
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

/** A refusal before the lookup: the address failed too often. */
type Blocked = Extract<IdentityKeyCheck, { is: "blocked" }>;

/**
 * Runs `look` as one try of an identity's key for a caller at `address`,
 * which is read only when the build counts failed tries. A `null` from
 * `look` is a failed try.
 */
const triedFrom = async <T>(
  address: () => string,
  look: () => Promise<T | null>,
): Promise<T | Blocked | null> => {
  const limit = getAuthKeyFailureLimit();
  if (!limit) return look();
  const tried = await limit.reserve(address());
  if (tried.is === "refused") {
    return {
      is: "blocked",
      retryAfterSeconds: tried.retryAfterSeconds,
      why: tried.why,
    };
  }
  let found: T | null;
  try {
    found = await look();
  } catch (err) {
    // Not a failed try: the lookup itself broke.
    await tried.settle({ failed: false });
    throw err;
  }
  await tried.settle({ failed: found === null });
  return found;
};

/**
 * Checks a bearer as an identity's key for a caller at `address`. `null`:
 * not an identity's key, or one that does not check out.
 */
export const checkIdentityKey = async (
  token: string,
  address: () => string,
  now: Date = new Date(),
): Promise<IdentityKeyCheck | null> =>
  isIdentityKeyToken(token)
    ? triedFrom(address, () => identityKeyStanding(token, now))
    : null;

/** A sign-up's own key, checked (`signup-key.ts`), or refused before. */
export type SignupKeyCheck = SignupKeyStanding | Blocked;

/**
 * Checks a bearer as a sign-up's own key, through the same count of failed
 * tries as every identity's key: a try fails only when the key is neither.
 */
export const checkSignupKey = async (
  token: string,
  address: () => string,
  now: Date = new Date(),
): Promise<SignupKeyCheck | null> =>
  isIdentityKeyToken(token)
    ? triedFrom(address, () => signupKeyStanding(token, now))
    : null;

/**
 * The secret that signs self-hosted session cookies, and the HMAC key the
 * gateway checks them with.
 *
 * Self-hosted logins are not optional any more: without a secret the identity
 * layer refuses to build, and every page would surface that as an unhandled
 * error rather than as the one-line configuration problem it is. The
 * dashboard's setup gate asks `isMissingSessionSecret` and says so instead.
 *
 * Env is read at call time (not module load) so long-lived processes and tests
 * see current values, and a value of only spaces counts as unset: compose
 * passes variables through as empty strings rather than leaving them out.
 * Pure env, safe for any bundle.
 */

/**
 * The variables the secret is read from, in order. `AUTH_SECRET` is the
 * library's own fallback name, accepted so an install configured with it
 * works rather than passing the setup gate and failing every sign-in.
 */
const SESSION_SECRET_VARS = ["BETTER_AUTH_SECRET", "AUTH_SECRET"] as const;

/**
 * The first of `SESSION_SECRET_VARS` that holds anything but spaces, exactly
 * as set (the value is a key, so it is never trimmed). The gateway picks its
 * secret by the same rule (`pick_session_secret` in
 * apps/gateway/crates/context/src/auth.rs): the API signs with this value and
 * the gateway checks with that one, so a change here is a change there.
 */
export const sessionSecret = (): string | undefined => {
  for (const name of SESSION_SECRET_VARS) {
    const value = process.env[name];
    if (value?.trim()) return value;
  }
  return undefined;
};

export const isMissingSessionSecret = (): boolean =>
  sessionSecret() === undefined;

/**
 * Refuse a `BETTER_AUTH_SECRETS` list. better-auth reads it on its own (a
 * versioned list, for rotating the secret) and signs with its first entry
 * over the secret it is given. The gateway checks every session cookie
 * with the one secret `sessionSecret` picks, so a list would sign each
 * cookie with a key the gateway does not know, and no sign-in would work. A
 * value of only spaces is refused too: the library acts on any value but an
 * empty one, and so does this check. The message names the variables and
 * never the value.
 */
export const assertOneSessionSecret = (): void => {
  if (!process.env.BETTER_AUTH_SECRETS) return;
  throw new Error(
    "BETTER_AUTH_SECRETS is set, but OneCLI signs sessions with " +
      "BETTER_AUTH_SECRET alone, the value the gateway checks them with. " +
      "Unset BETTER_AUTH_SECRETS and keep the secret in BETTER_AUTH_SECRET. " +
      "To change the secret, change BETTER_AUTH_SECRET on the API and the " +
      "gateway together: everyone signs in again.",
  );
};

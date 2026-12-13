/**
 * Whether this deployment can sign session cookies at all.
 *
 * Self-hosted logins are not optional any more — without a secret the identity
 * layer refuses to build, and every page would surface that as an unhandled
 * error rather than as the one-line configuration problem it is. The
 * dashboard's setup gate asks this and says so instead.
 *
 * Env is read at call time (not module load) so long-lived processes and tests
 * see current values, and values are trimmed before every presence test:
 * compose passes variables through as empty strings rather than leaving them
 * out. Pure env — safe for any bundle.
 */

/** Every variable the identity layer will accept as its signing secret. */
const SESSION_SECRET_VARS = ["BETTER_AUTH_SECRET", "AUTH_SECRET"] as const;

const isSet = (name: string): boolean => Boolean(process.env[name]?.trim());

/**
 * `AUTH_SECRET` counts because better-auth falls back to it: a deployment
 * configured that way genuinely has working logins, and reporting it as
 * unconfigured would send a working install to the setup screen.
 */
export const isMissingSessionSecret = (): boolean =>
  !SESSION_SECRET_VARS.some(isSet);

/**
 * Refuse a `BETTER_AUTH_SECRETS` list. better-auth reads it on its own (a
 * versioned list, for rotating the secret) and signs with its first entry
 * over the secret it is given. The gateway checks every session cookie
 * with BETTER_AUTH_SECRET alone, so a list would sign each cookie with a key
 * the gateway does not know, and no sign-in would work. A value of only
 * spaces is refused too: the library acts on any value but an empty one,
 * and so does this check. The message names the variables and never the
 * value.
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

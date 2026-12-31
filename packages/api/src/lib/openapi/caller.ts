import type { Context } from "hono";
import type { AuthContext } from "../../providers/types";
import type { SignupCaller } from "../../services/agent-signup-service";
import type { IdentityPrincipal } from "../../services/identity-auth";
import type { CallingIdentity } from "../../services/vault-service";
import type { ApiEnv } from "../../types";

/**
 * Who called a route with `auth: "userOrIdentity"`: the identity when it
 * called as itself (a machine's auth key, a device key that only starts
 * sessions), else the person. The one place a handler reads it, so no
 * handler takes an identity for a person.
 */
export const callerOf = (c: Context<ApiEnv>): AuthContext | CallingIdentity => {
  const principal = c.get("identity");
  if (!principal) return c.get("auth");
  const { organizationId, ...identity } = principal;
  return { identity, organizationId };
};

/**
 * The identity that called a route with `auth: "identity"` or `"device"`.
 * The route's auth mode sets it before any handler runs, so a missing one
 * is a route wired to the wrong mode.
 */
export const identityOf = (c: Context<ApiEnv>): IdentityPrincipal => {
  const principal = c.get("identity");
  if (!principal) throw new Error("this route is not for an identity");
  return principal;
};

/**
 * The sign-up whose own key called a route with `auth: "signupKey"`. The
 * auth mode sets it before any handler runs, so a missing one is a route
 * wired to the wrong mode.
 */
export const signupCallerOf = (c: Context<ApiEnv>): SignupCaller => {
  const caller = c.get("signupKey");
  if (!caller) throw new Error("this route is not for a sign-up's key");
  return caller;
};

/**
 * The device that called a route with `auth: "device"`, with its person.
 * The auth mode lets no machine in, so one here is a route wired to the
 * wrong mode.
 */
export const deviceOf = (
  c: Context<ApiEnv>,
): Extract<IdentityPrincipal, { kind: "device" }> => {
  const principal = identityOf(c);
  if (principal.kind !== "device") {
    throw new Error("a device route was called by a machine");
  }
  return principal;
};

import type { Context } from "hono";
import type { AuthContext } from "../../providers/types";
import type { IdentityPrincipal } from "../../services/identity-auth";
import type { CallingIdentity } from "../../services/vault-service";
import type { ApiEnv } from "../../types";

/**
 * Who called a route with `auth: "userOrIdentity"`: the identity when an
 * auth key was sent, else the person. The one place a handler reads it, so
 * no handler takes an identity for a person.
 */
export const callerOf = (c: Context<ApiEnv>): AuthContext | CallingIdentity => {
  const principal = c.get("identity");
  if (!principal) return c.get("auth");
  const { organizationId, ...identity } = principal;
  return { identity, organizationId };
};

/**
 * The identity that called a route with `auth: "identity"`. The route's
 * auth mode sets it before any handler runs, so a missing one is a route
 * wired to the wrong mode.
 */
export const identityOf = (c: Context<ApiEnv>): IdentityPrincipal => {
  const principal = c.get("identity");
  if (!principal) throw new Error("this route is not for an identity");
  return principal;
};

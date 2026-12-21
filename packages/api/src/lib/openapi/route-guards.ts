import type { Context, MiddlewareHandler } from "hono";
import { getSignupThrottle } from "../../providers/signup-throttle";
import type { ApiEnv } from "../../types";
import { isForeignOrigin } from "../better-auth";
import { errorResponse } from "./errors";

/**
 * What the routes of an agent with no credential, and of the person who
 * answers it, put in front of their handlers: agent sign-ups
 * (`signups.ts`).
 */

/**
 * The build's throttle in front of a call that needs no sign-in, before
 * the handler opens a transaction. One count per client address for all of
 * these calls together. Read at call time, as every edition slot is. No
 * throttle: on.
 */
export const noSignInThrottle: MiddlewareHandler<ApiEnv> = async (c, next) => {
  const throttle = getSignupThrottle();
  if (throttle) return throttle(c, next);
  await next();
};

/**
 * The route with these first, ahead of its own middleware and in this
 * order. On the route's definition itself, so it stays one described route
 * and its neighbours under the same path are not held.
 */
export const withBefore = <
  R extends { middleware: MiddlewareHandler<ApiEnv>[] },
>(
  route: R,
  ...first: MiddlewareHandler<ApiEnv>[]
): R => ({ ...route, middleware: [...first, ...route.middleware] });

/** A person's call refuses a page that is not this deployment's. */
export const fromForeignPage = (c: Context): boolean =>
  isForeignOrigin(c.req.header("origin"));

export const foreignPageRefusal = (c: Context) =>
  errorResponse(c, "forbidden", "Not allowed.");

/** An answer that shows a secret once is never kept by a cache. */
export const neverStored = (c: Context) =>
  c.header("Cache-Control", "no-store");

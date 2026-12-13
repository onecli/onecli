import type { OpenAPIHono, RouteConfig, RouteHandler } from "@hono/zod-openapi";
import type { SessionUserContext } from "../../middleware/auth/session";
import type { ApiEnv } from "../../types";

/**
 * What the handler of an `auth: "person"` route can read of its caller: the
 * person, and nothing else. `auth` (the organization, the vault, the role)
 * is not in this type, so reading it does not compile.
 */
export type PersonEnv = {
  Variables: { sessionUser: SessionUserContext };
};

/** The handler of a person route: the route's own types, the person's env. */
export type PersonHandler<R extends RouteConfig> = RouteHandler<R, PersonEnv>;

/**
 * Mounts a route made with `v2Route({ auth: "person" })`. The handler's
 * context is typed with the person only. Mount such a route with this, never
 * with `app.openapi` directly: there the context would still offer `auth`,
 * which this mode never sets.
 */
export const mountPersonRoute = <R extends RouteConfig>(
  app: OpenAPIHono<ApiEnv>,
  route: R,
  handler: PersonHandler<R>,
): void => {
  // The one assertion in this file. hono's `Context` cannot be narrowed by
  // assignment (its `set` makes the env type fixed in both directions), and
  // the handler only sees FEWER variables than the app has, so everything it
  // can read or set exists.
  const run: unknown = handler;
  app.openapi(route, run as RouteHandler<R, ApiEnv>);
};

import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { createV2Router, isV2Route } from "./route";

/**
 * `/v2` routes a build adds to the shared ones (`ApiHooks.v2Routes`). The
 * function gets a router of its own and mounts on it with `app.openapi`.
 */
export type BuildV2Routes = (app: OpenAPIHono<ApiEnv>) => void;

interface MountedRoute {
  method: string;
  path: string;
}

/** `/a/:id` and `/a/{id}` both read as `/a/{}`: a parameter has no name here. */
const segmentsOf = (path: string): string[] =>
  path
    .split("/")
    .filter((part) => part !== "")
    .map((part) =>
      part.startsWith(":") || part.startsWith("{") ? "{}" : part,
    );

/**
 * Whether one request could match both paths: the same number of parts, and
 * each pair equal or a parameter on either side. So `/vaults/shared` meets
 * `/vaults/{id}`, though the two are spelled differently.
 */
export const pathsMeet = (a: string, b: string): boolean => {
  const left = segmentsOf(a);
  const right = segmentsOf(b);
  return (
    left.length === right.length &&
    left.every(
      (part, i) => part === right[i] || part === "{}" || right[i] === "{}",
    )
  );
};

const mountedOn = (app: OpenAPIHono<ApiEnv>): MountedRoute[] =>
  app.routes.map((route) => ({ method: route.method, path: route.path }));

const show = (route: MountedRoute): string =>
  `${route.method} ${route.path.replace(/:([^/]+)/g, "{$1}")}`;

/**
 * Mounts a build's `/v2` routes after the shared ones, and refuses to start
 * when one of them would get around what every `/v2` route has:
 *
 * - each must be made with `v2Route()` and mounted with `app.openapi`, so it
 *   has the same sign-in, the same error answers and the same handling of
 *   `Idempotency-Key` as a shared route. A plain `app.get`, or a middleware
 *   on `*`, is refused;
 * - none may take a path a shared route answers, under any spelling. A
 *   build adds routes. It never replaces one.
 *
 * The build's routes sit on a router of their own, so nothing they register
 * can run in front of a shared route.
 */
export const mountBuildRoutes = (
  app: OpenAPIHono<ApiEnv>,
  add: BuildV2Routes,
): void => {
  const own = createV2Router();
  add(own);

  const wrapped = new Set<string>();
  for (const definition of own.openAPIRegistry.definitions) {
    if (definition.type !== "route") continue;
    if (!isV2Route(definition.route)) continue;
    wrapped.add(
      `${definition.route.method.toUpperCase()} ${definition.route.path}`,
    );
  }

  const shared = mountedOn(app);
  for (const route of mountedOn(own)) {
    if (!wrapped.has(show(route))) {
      throw new Error(
        `/v2 route ${show(route)}: a build's route must be made with v2Route() and mounted with app.openapi().`,
      );
    }
    const taken = shared.find(
      (other) =>
        (other.method === route.method || other.method === "ALL") &&
        pathsMeet(other.path, route.path),
    );
    if (taken) {
      throw new Error(
        `/v2 route ${show(route)}: the shared route ${show(taken)} already answers this path.`,
      );
    }
  }

  app.route("/", own);
};

/**
 * The path prefixes the api serves at the root of its origin, one per API
 * version. `createApiApp` mounts exactly these, and everything that routes
 * one origin by path (the dev rewrites, the dashboard's proxy, the Helm
 * chart, the reverse proxy configs in docs/self-hosting.md) must send each
 * of them to the api. `scripts/helm-chart.test.mjs` and
 * `scripts/self-hosting-docs.test.mjs` read this list from this file.
 */
export const API_V1_PREFIX = "/v1";
export const API_V2_PREFIX = "/v2";

export const API_SURFACE_PREFIXES = [API_V1_PREFIX, API_V2_PREFIX] as const;

/** True for a path under one of the api's version prefixes. */
export const isApiSurfacePath = (pathname: string): boolean =>
  API_SURFACE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );

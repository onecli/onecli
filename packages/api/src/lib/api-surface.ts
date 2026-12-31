/**
 * The paths the api serves at the root of its origin: one prefix per API
 * version, the MCP prefix, and two well-known OAuth paths. Everything that
 * routes one origin by path (the dev rewrites, the dashboard's proxy, the
 * Helm chart, the reverse proxy configs in docs/self-hosting.md) must send
 * each of them to the api. `scripts/helm-chart.test.mjs` and
 * `scripts/self-hosting-docs.test.mjs` read them from this file
 * (`scripts/lib/api-surface.mjs`), and `next-config-bake.test.ts` holds the
 * dev rewrites to them.
 */
export const API_V1_PREFIX = "/v1";
export const API_V2_PREFIX = "/v2";

/** The MCP endpoints. Not an API version. The bare path is an endpoint
 *  too, so a router sends `/mcp` itself as well as everything under it. */
export const MCP_PREFIX = "/mcp";

export const API_SURFACE_PREFIXES = [
  API_V1_PREFIX,
  API_V2_PREFIX,
  MCP_PREFIX,
] as const;

/** The authorization server's document (RFC 8414). One exact path. */
export const OAUTH_AUTHORIZATION_SERVER_PATH =
  "/.well-known/oauth-authorization-server";

/** The protected resource documents (RFC 9728): this path for the api, and
 *  one under it for each MCP endpoint. A router sends both. */
export const OAUTH_PROTECTED_RESOURCE_PREFIX =
  "/.well-known/oauth-protected-resource";

/** True for a path under one of the api's prefixes. */
export const isApiSurfacePath = (pathname: string): boolean =>
  API_SURFACE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );

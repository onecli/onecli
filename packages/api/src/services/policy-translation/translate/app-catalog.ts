import {
  allGroupTools,
  getAppPermissionDefinition,
  hostPatternsOf,
  type AppTool,
} from "../../../apps/app-permissions";
import { endpointMatches } from "../endpoint-match";
import { hostMatches } from "../../../lib/path-match";
import { classifyGraphqlBody } from "../graphql";
import { classifyLfsBatchBody, isLfsBatchPath } from "../lfs";
import type { OldCondition, PolicyRequest } from "../types";

/** Look up a catalog tool by (provider, toolId) — mirrors resolvePermissionChanges. */
export const getAppTool = (
  provider: string,
  toolId: string,
): AppTool | undefined => {
  const def = getAppPermissionDefinition(provider);
  if (!def) return undefined;
  for (const group of def.groups) {
    for (const tool of allGroupTools(group)) {
      if (tool.id === toolId) return tool;
    }
  }
  return undefined;
};

export interface RuleVariant {
  pathPattern: string;
  method: string | null;
}

/**
 * The paths×methods a tool fans into: its path plus aliases, times its methods
 * (`null` = any method). The gateway re-expands an app target the same way
 * (`catalog.rs::app_target_matches`).
 */
export const allRuleVariants = (tool: AppTool): RuleVariant[] => {
  const paths = [tool.pathPattern, ...(tool.aliasPatterns ?? [])];
  const methods: (string | null)[] = tool.methods ?? [tool.method ?? null];
  return paths.flatMap((p) =>
    methods.map((m) => ({ pathPattern: p, method: m })),
  );
};

/**
 * Does `request` hit any tool in an app target? A tool matches when the request
 * host matches the tool's host and any of its path×method variants matches
 * (subject to the rule's conditions, and loosely on the path when the rule
 * `restricts`), and - for a `graphqlOps`-tagged tool, or an `lfsOps`-tagged
 * tool on a Git LFS batch request - when the fail-closed body classifier
 * agrees with the tool's operation kind.
 * An unknown toolId matches nothing.
 */
export const appTargetMatches = (
  request: PolicyRequest,
  provider: string,
  toolIds: string[],
  conditions: OldCondition[] | null,
  restricts: boolean,
): boolean =>
  toolIds.some((toolId) => {
    const tool = getAppTool(provider, toolId);
    if (!tool) return false;
    if (!hostPatternsOf(tool).some((h) => hostMatches(request.host, h)))
      return false;
    const queryStart = request.path.indexOf("?");
    if (tool.excludedQueryParams && queryStart !== -1) {
      const query = new URLSearchParams(request.path.slice(queryStart + 1));
      if (tool.excludedQueryParams.some((name) => query.has(name)))
        return false;
    }
    if (tool.graphqlOps) {
      // A URL query string fails closed to "mutation": some GraphQL servers
      // honor `?query=` URL operations and the path matcher strips query
      // strings, so a URL param could smuggle an operation the body
      // classifier never saw. Mirrors catalog.rs.
      const classified = request.path.includes("?")
        ? "mutation"
        : classifyGraphqlBody(request.body);
      if (classified !== tool.graphqlOps) return false;
    }
    if (tool.lfsOps && isLfsBatchPath(request.path)) {
      // The same rule for a URL query string: it fails closed to "upload".
      // Mirrors catalog.rs.
      const classified = request.path.includes("?")
        ? "upload"
        : classifyLfsBatchBody(request.body);
      if (classified !== tool.lfsOps) return false;
    }
    return allRuleVariants(tool).some((v) =>
      endpointMatches(request, {
        pathPattern: v.pathPattern,
        method: v.method,
        conditions,
        restricts,
      }),
    );
  });

/**
 * Does `host` match ANY catalog tool host of `provider`? The WHOLE-app match
 * behind a tool-LESS app target (the dialog's "All connections" and an
 * empty-tools resolved `connection` target): host-only — any path/method,
 * conditions ignored — the exact `secret`-target mirror
 * (`catalog.rs::app_target_matches`, empty-tools branch). A tool-narrowed
 * target runs the per-tool fan-out instead (`appTargetMatches`). A
 * catalog-less/unknown provider matches nothing (fail-safe: the permit surface
 * can never exceed the catalog).
 */
export const providerHostMatches = (
  host: string,
  provider: string,
): boolean => {
  const def = getAppPermissionDefinition(provider);
  if (!def) return false;
  return def.groups.some((group) =>
    allGroupTools(group).some((tool) =>
      hostPatternsOf(tool).some((pattern) => hostMatches(host, pattern)),
    ),
  );
};

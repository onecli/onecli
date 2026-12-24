import { getAppPermissionDefinition } from "../apps/app-permissions";
import { hostPatternsOf, methodsOf } from "../apps/app-permissions/types";
import type {
  AppPermissionDefinition,
  AppTool,
} from "../apps/app-permissions/types";
import { STRICTNESS } from "../lib/permission-levels";
import type { PermissionLevel } from "../lib/permission-levels";
import { appTargetMatches } from "./policy-translation/translate/app-catalog";
import type { PolicyRequest } from "./policy-translation/types";

/**
 * The order of an app's tool rows. Two tools can describe one request:
 * GitHub's "Read repository" covers every path of a repository, its pull
 * requests included, which "List pull requests" names too. The gateway stops
 * at the first row that matches, so the narrower tool has to come first, or
 * its own level never decides the request it is named for.
 */

/** Stands for a `*` in a pattern: no catalog spells it out. */
const ANY = "zz9";
const ANY_METHOD = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
/** One body of each kind a tool can be told apart by (`graphqlOps`, `lfsOps`). */
const BODIES = [
  '{"query":"query { a }"}',
  '{"query":"mutation { a }"}',
  '{"operation":"download","objects":[]}',
  '{"operation":"upload","objects":[]}',
];

/**
 * Whether a tool describes a request, at its widest: a row at Never or Needs
 * approval also matches other spellings of the tool's path (`restricts`).
 */
const matches = (provider: string, tool: string, request: PolicyRequest) =>
  appTargetMatches(request, provider, [tool], null, true);

/** Paths a pattern matches. A `*` at the end also reaches deeper paths. */
const samplePaths = (pattern: string): string[] => {
  const path = pattern.replaceAll("*", ANY);
  return pattern.endsWith("*") ? [path, `${path}/${ANY}`] : [path];
};

/** Requests that between them show everything a tool matches. */
export const samplesOf = (provider: string, tool: AppTool): PolicyRequest[] => {
  const methods = methodsOf(tool);
  const bodies = tool.graphqlOps || tool.lfsOps ? BODIES : [undefined];
  return hostPatternsOf(tool)
    .flatMap((host) =>
      [tool.pathPattern, ...(tool.aliasPatterns ?? [])]
        .flatMap(samplePaths)
        .flatMap((path) =>
          (methods.length > 0 ? methods : ANY_METHOD).flatMap((method) =>
            bodies.map((body) => ({
              host: host.replaceAll("*", ANY),
              path,
              method,
              body,
              hasInjections: true,
              isLlmHost: false,
            })),
          ),
        ),
    )
    .filter((request) => matches(provider, tool.id, request));
};

export interface ToolOverlap {
  /** The two tools describe some request in common. */
  overlaps: (a: string, b: string) => boolean;
  /** `a` describes only requests `b` describes too, and not all of them. */
  narrower: (a: string, b: string) => boolean;
}

const NO_OVERLAP: ToolOverlap = {
  overlaps: () => false,
  narrower: () => false,
};

const compareTools = (definition: AppPermissionDefinition): ToolOverlap => {
  const samples = new Map<string, PolicyRequest[]>();
  for (const tool of definition.groups.flatMap((group) => group.tools)) {
    samples.set(tool.id, [
      ...(samples.get(tool.id) ?? []),
      ...samplesOf(definition.provider, tool),
    ]);
  }
  // For each tool, how much of what it matches every tool of the app does.
  const reach = new Map<string, Map<string, "some" | "all">>();
  for (const [tool, requests] of samples) {
    const row = new Map<string, "some" | "all">();
    for (const other of samples.keys()) {
      const hits = requests.filter((request) =>
        matches(definition.provider, other, request),
      ).length;
      if (hits > 0) row.set(other, hits === requests.length ? "all" : "some");
    }
    reach.set(tool, row);
  }
  const reached = (a: string, b: string) => reach.get(a)?.get(b);
  return {
    overlaps: (a, b) =>
      reached(a, b) !== undefined || reached(b, a) !== undefined,
    narrower: (a, b) => reached(a, b) === "all" && reached(b, a) !== "all",
  };
};

/** A catalog never changes while the server runs: each is compared once. */
const compared = new WeakMap<AppPermissionDefinition, ToolOverlap>();

/** How the tools of an app's catalog overlap, read from the real matcher. */
export const toolOverlapOf = (provider: string): ToolOverlap => {
  const definition = getAppPermissionDefinition(provider);
  if (!definition) return NO_OVERLAP;
  const known = compared.get(definition) ?? compareTools(definition);
  compared.set(definition, known);
  return known;
};

/**
 * The tools in the order their rows are stored: a narrower tool before every
 * broader one, then the stricter level first, so two tools that describe the
 * same requests (every Linear query is one `POST /graphql`) never give the
 * looser level. Otherwise the order they came in.
 */
export const narrowestFirst = <
  T extends { tool: string; level: PermissionLevel },
>(
  tools: T[],
  { narrower }: ToolOverlap,
): T[] => {
  // A tool inside another has fewer tools inside itself than the other has.
  const breadth = new Map(
    tools.map(({ tool }) => [
      tool,
      tools.filter((other) => narrower(other.tool, tool)).length,
    ]),
  );
  return [...tools].sort(
    (a, b) =>
      (breadth.get(a.tool) ?? 0) - (breadth.get(b.tool) ?? 0) ||
      STRICTNESS[b.level] - STRICTNESS[a.level],
  );
};

// An app's tools with their class, from its catalog. Pure (the catalog
// only), so the permission service and the grant check read one rule.

import { getAppPermissionDefinition } from "./app-permissions";
import {
  hostPatternsOf,
  methodsOf,
  type AppPermissionDefinition,
} from "./app-permissions/types";

export const TOOL_CLASSES = ["read", "write"] as const;
export type ToolClass = (typeof TOOL_CLASSES)[number];

/**
 * An app's tools with their class, in catalog order. A tool listed under
 * both classes is a write.
 */
export const toolClassesOf = (provider: string): Map<string, ToolClass> => {
  const classes = new Map<string, ToolClass>();
  for (const group of getAppPermissionDefinition(provider)?.groups ?? []) {
    for (const tool of group.tools) {
      if (classes.get(tool.id) !== "write")
        classes.set(tool.id, group.category);
    }
  }
  return classes;
};

const NONE_SHARED: ReadonlyMap<string, readonly string[]> = new Map();

/** A catalog never changes while the server runs: each is read once. */
const shared = new WeakMap<
  AppPermissionDefinition,
  ReadonlyMap<string, readonly string[]>
>();

/**
 * For each tool of an app, the other tools that are the same request to
 * the gateway: same host, method, path and body kind. The gateway cannot
 * tell such tools apart, so the strictest level set on one of them decides
 * them all (monday.com's five queries are one `POST /v2`). Only exact
 * matches: two patterns that overlap in part are not counted.
 */
export const sameRequestTools = (
  provider: string,
): ReadonlyMap<string, readonly string[]> => {
  const definition = getAppPermissionDefinition(provider);
  if (!definition) return NONE_SHARED;
  const known = shared.get(definition) ?? groupByRequest(definition);
  shared.set(definition, known);
  return known;
};

const groupByRequest = (
  definition: AppPermissionDefinition,
): Map<string, string[]> => {
  const byRequest = new Map<string, Set<string>>();
  for (const group of definition.groups) {
    for (const tool of group.tools) {
      const methods = methodsOf(tool);
      for (const host of hostPatternsOf(tool)) {
        for (const path of [tool.pathPattern, ...(tool.aliasPatterns ?? [])]) {
          for (const method of methods.length > 0 ? methods : ["*"]) {
            const request = [
              host,
              method,
              path,
              tool.graphqlOps ?? "",
              tool.lfsOps ?? "",
            ].join(" ");
            const tools = byRequest.get(request) ?? new Set<string>();
            tools.add(tool.id);
            byRequest.set(request, tools);
          }
        }
      }
    }
  }
  const same = new Map<string, Set<string>>();
  for (const tools of byRequest.values()) {
    if (tools.size < 2) continue;
    for (const tool of tools) {
      const others = same.get(tool) ?? new Set<string>();
      for (const other of tools) if (other !== tool) others.add(other);
      same.set(tool, others);
    }
  }
  return new Map([...same].map(([tool, others]) => [tool, [...others]]));
};

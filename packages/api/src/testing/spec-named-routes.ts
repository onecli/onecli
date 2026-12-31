import { readFileSync } from "node:fs";

/**
 * Reads a written /v2 document for the routes it declares and the routes
 * its words name, so a description can never point a reader at a route
 * that does not exist. Tests only.
 */

const METHODS = ["get", "post", "put", "patch", "delete"];
const NAMED = /\b(GET|POST|PUT|PATCH|DELETE) (\/v2\/[A-Za-z0-9_\-/{}<>]*)/g;

/** `GET /v2/vaults/{}/sources`: the method, and the path with every id blank. */
const shape = (method: string, path: string): string =>
  `${method.toUpperCase()} ${path
    .replace(/\{[^}]*\}|<[^>]*>/g, "{}")
    .replace(/\/+$/, "")}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface SpecRoutes {
  /** Every declared route, as `shape` writes it. */
  declared: Set<string>;
  /** Every route a summary or description names, the same way. */
  named: Set<string>;
}

export const specRoutesOf = (doc: unknown): SpecRoutes => {
  const declared = new Set<string>();
  const named = new Set<string>();
  const paths = isRecord(doc) && isRecord(doc.paths) ? doc.paths : {};
  for (const [path, item] of Object.entries(paths)) {
    if (!isRecord(item)) continue;
    for (const method of METHODS) {
      if (method in item) declared.add(shape(method, path));
    }
  }
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, inner] of Object.entries(value)) {
      if (
        (key === "description" || key === "summary") &&
        typeof inner === "string"
      ) {
        for (const match of inner.matchAll(NAMED)) {
          const [, method = "", path = ""] = match;
          named.add(shape(method, path));
        }
      } else {
        walk(inner);
      }
    }
  };
  walk(doc);
  return { declared, named };
};

export const readSpecRoutes = (file: string): SpecRoutes =>
  specRoutesOf(JSON.parse(readFileSync(file, "utf8")));

/** The named routes that no declared route answers, sorted. */
export const namedButNotDeclared = (
  named: Iterable<string>,
  declared: ReadonlySet<string>,
): string[] => [...new Set(named)].filter((r) => !declared.has(r)).sort();

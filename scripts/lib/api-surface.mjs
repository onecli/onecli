// Reads the api's version prefixes from packages/api/src/lib/api-surface.ts,
// the one list `createApiApp` mounts. The route guard tests use it so a new
// API version cannot be mounted without every one-origin route table
// sending it to the api.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const readApiSurfacePrefixes = (repo) => {
  const source = readFileSync(
    join(repo, "packages/api/src/lib/api-surface.ts"),
    "utf8",
  );
  const named = new Map(
    [...source.matchAll(/export const (API_\w+_PREFIX) = "(\/[^"]+)";/g)].map(
      (m) => [m[1], m[2]],
    ),
  );
  const list = source.match(
    /export const API_SURFACE_PREFIXES = \[([^\]]*)\]/,
  );
  if (!list) throw new Error("API_SURFACE_PREFIXES not found in api-surface.ts");
  const prefixes = list[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((name) => {
      const value = named.get(name);
      if (!value) throw new Error(`${name} has no string value in api-surface.ts`);
      return value;
    });
  if (prefixes.length === 0) throw new Error("API_SURFACE_PREFIXES is empty");
  return prefixes;
};

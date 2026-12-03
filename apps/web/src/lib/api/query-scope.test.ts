import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every cached answer must be stored under the organization the screen
 * shows. Query keys take that organization from the router's pathname
 * (`useQueryKeys`), never from `window.location`, which still names the
 * previous organization while a switch renders. These read the source,
 * because the mistake they guard is a line of code: a key built from the
 * address again, or a list keeping another organization's rows.
 */

const SRC = join(import.meta.dirname, "..", "..");

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [path]
      : [];
  });

/** A file's code without its comments, which may name what they warn of. */
const code = (file: string): string =>
  readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

/** The source files whose code matches `pattern`, relative to `src/`. */
const filesMatching = (pattern: RegExp): string[] =>
  sourceFiles(SRC)
    .filter((file) => pattern.test(code(file)))
    .map((file) => relative(SRC, file))
    .sort();

/** Code that builds or uses a query key. */
const USES_KEYS = /\bqueryKey\b|\bQueryKeys\b|\buseQueryKeys\b/;

/** Code that reads the scope off the address or the request's headers. */
const READS_ADDRESS_SCOPE =
  /window\.location\.pathname|\bgetOrganizationId\b|\bgetWorkspaceId\b|\bcommittedApiScope\b/;

describe("the scope of query keys", () => {
  it("is built in one place, from the route being drawn", () => {
    expect(filesMatching(/\bqueryKeysFor\(/)).toEqual([
      "hooks/use-query-keys.ts",
    ]);
  });

  it("is never read off the address by code that keys a query", () => {
    const both = sourceFiles(SRC)
      .filter((file) => {
        const text = code(file);
        return USES_KEYS.test(text) && READS_ADDRESS_SCOPE.test(text);
      })
      .map((file) => relative(SRC, file));
    expect(both).toEqual([]);
  });

  it("is not reached by a list keeping another organization's rows", () => {
    // `keepPreviousData` keeps whatever the last key held, another
    // organization's included. `keepPreviousWithin(root)` keeps it only
    // inside the organization's root.
    expect(filesMatching(/\bkeepPreviousData\b/)).toEqual([]);
  });

  it("the patterns see the mistakes they guard", () => {
    expect(USES_KEYS.test("useQuery({ queryKey: [...] })")).toBe(true);
    expect(READS_ADDRESS_SCOPE.test("window.location.pathname.match(")).toBe(
      true,
    );
    expect(READS_ADDRESS_SCOPE.test("const org = getOrganizationId();")).toBe(
      true,
    );
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findDbImportChains, valueImports } from "./client-bundle.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

test("no client component reaches @onecli/db through a value import", () => {
  const chains = findDbImportChains(repo);
  assert.deepEqual(
    chains.map((c) => c.join(" -> ")),
    [],
    'a "use client" file pulls the database client into the browser',
  );
});

test("type-only imports are erased, so they are not followed", () => {
  assert.deepEqual(
    valueImports(
      [
        'import type { A } from "x";',
        'import { type B, type C } from "y";',
        'export type { D } from "z";',
      ].join("\n"),
    ),
    [],
  );
});

test("value imports, mixed clauses, side effects and re-exports are followed", () => {
  assert.deepEqual(
    valueImports(
      [
        'import { a } from "one";',
        'import { type B, c } from "two";',
        'import * as ns from "three";',
        'import "four";',
        'export { e } from "five";',
        'const m = import("six");',
      ].join("\n"),
    ),
    ["one", "two", "three", "four", "five", "six"],
  );
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// The dashboard has no server actions. Every read and write goes through the
// API (`/v2` routes declared with v2Route, the typed lib/api client and
// React Query hooks). A "use server" directive, at the top of a module or
// inside a function, would compile to a POST endpoint any signed-in browser
// can call, outside the API's auth, fencing and audit. This fails on one.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WEB_SRC = join(ROOT, "apps/web/src");
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
// The directive as a statement: quoted, then a semicolon, a newline or the end.
const DIRECTIVE = /^\s*(["'])use server\1\s*;?\s*$/m;

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === ".next") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walk(path);
    return SOURCE.test(entry.name) ? [path] : [];
  });

test("apps/web/src holds no server actions", () => {
  const offenders = walk(WEB_SRC)
    .filter((file) => DIRECTIVE.test(readFileSync(file, "utf8")))
    .map((file) => relative(ROOT, file));
  assert.deepEqual(
    offenders,
    [],
    `"use server" found. Add a /v2 route (v2Route) and a hook instead:\n${offenders.join("\n")}`,
  );
});

test("the check sees a directive, at the top or in a function", () => {
  assert.ok(DIRECTIVE.test('"use server";\nexport const a = 1;'));
  assert.ok(DIRECTIVE.test("const f = async () => {\n  'use server'\n};"));
  assert.ok(!DIRECTIVE.test('// a comment about "use server" here'));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The api's private settings module (packages/api/src/private/env.ts) holds
// server secrets: the staff notice webhook and the key service's key. Only
// api and api-server code may read it. The web app bundles code for the
// browser, so no file under apps/web may import it, by package name or by
// path. The web reads its own hosted settings from apps/web/src/private/env.ts.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Built at runtime so this file never matches its own scan.
const PKG = ["@onecli/api-private", "env"].join("/");
const REL = ["packages/api/src/private", "env"].join("/");
// A sibling module of the same package, which the guard must not flag.
const SIBLING = ["@onecli/api-private", "notifications", "other"].join("/");
// The web's own settings, through its alias, which the guard must not flag.
const WEB_OWN = ["@private", "env"].join("/");

/** True when `text` imports or requires the module, by name or by path. */
export const importsApiPrivateEnv = (text) =>
  new RegExp(
    String.raw`(from\s+|import\s*\(\s*|require\s*\(\s*)["'][^"']*(` +
      `${PKG}|${REL}` +
      String.raw`)(\.ts)?["']`,
  ).test(text);

// Inside a git hook, git exports GIT_DIR and friends for the checkout that
// ran it. Clear them so git finds the tree from `cwd` alone.
const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
);

/** Tracked and untracked web files whose text names the module at all. */
const webCandidates = () => {
  try {
    return execFileSync(
      "git",
      ["grep", "-l", "--untracked", "-E", `${PKG}|${REL}`, "--", "apps/web"],
      { cwd: ROOT, encoding: "utf8", env: gitEnv },
    )
      .split("\n")
      .filter(Boolean);
  } catch (error) {
    // git grep exits 1 when nothing matches.
    if (error.status === 1) return [];
    throw error;
  }
};

test("the matcher sees every import form", () => {
  for (const line of [
    `import { A } from "${PKG}";`,
    `import { B } from '${PKG}';`,
    `import type { X } from "../../../../${REL}";`,
    `const m = await import("${PKG}");`,
    `const m = require("../../${REL}.ts");`,
  ]) {
    assert.ok(importsApiPrivateEnv(line), line);
  }
  for (const line of [
    `import { C } from "${SIBLING}";`,
    `import { D } from "${WEB_OWN}";`,
    `import { X } from "./env";`,
  ]) {
    assert.ok(!importsApiPrivateEnv(line), line);
  }
});

test("no web file imports the api's private settings", () => {
  const offenders = webCandidates().filter((file) =>
    importsApiPrivateEnv(readFileSync(join(ROOT, file), "utf8")),
  );
  assert.deepEqual(
    offenders,
    [],
    "apps/web must not import the api's private settings (server secrets); use apps/web/src/private/env.ts",
  );
});

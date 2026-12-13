// The legacy-compatibility ledger's enforcement: every class-(A) site (the
// code scheduled for deletion at the next major) carries one grep-able
// marker, and the marker appears NOWHERE else — so the cleanup is one grep
// away and the ledgered set cannot silently grow or rot. The ledger itself
// (with the why per site) lives in packages/api/src/lib/public-origins.ts.
// The list is empty today: a new shim adds its files here and to the ledger.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

const ROOT = join(new URL(".", import.meta.url).pathname, "..");

// Built at runtime so this file never matches its own scan.
const MARKER = ["LEGACY(", "next-major)"].join("");

const SITES = [];

test("every ledgered legacy site carries the marker", () => {
  for (const site of SITES) {
    const path = join(ROOT, site);
    assert.ok(
      readFileSync(path, "utf8").includes(MARKER),
      `${site} lost its ${MARKER} marker; update the ledger in public-origins.ts`,
    );
  }
});

test("the marker appears ONLY at ledgered sites", () => {
  // git grep over tracked files: no node_modules, no build output. It exits
  // 1 when nothing matches, which is a clean answer here, not a failure.
  const grep = spawnSync(
    "git",
    ["grep", "-l", "--fixed-strings", MARKER, "--", "."],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.ok(
    grep.status === 0 || grep.status === 1,
    `git grep failed: ${grep.stderr}`,
  );
  const found = grep.stdout
    .split("\n")
    .filter(Boolean)
    .filter((f) => f !== "scripts/legacy-marker.test.mjs");
  const unledgered = found.filter((f) => !SITES.includes(f));
  assert.deepEqual(
    unledgered,
    [],
    "new legacy-marked code must join the ledger in public-origins.ts",
  );
});

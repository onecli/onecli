// The upgrade contract, shared by the two self-host front doors.
//
// scripts/install.sh (POSIX sh, no toolchain) and `pnpm run setup` (Node ESM)
// cannot share an implementation, and scripts/setup/detect.mjs states the rule
// they must both satisfy: "the two front doors must provision identically or
// an install's behavior would depend on which door it came through." This file
// is where that identity is enforced. If you change one door, this fails until
// you change the other.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(join(REPO, rel), "utf8");

/**
 * Executable lines only. These files DOCUMENT the destructive commands they
 * must never run, so scanning raw source would match the warnings rather than
 * the code they warn about.
 */
const codeOf = (body, comment) =>
  body
    .split("\n")
    .filter((line) => !new RegExp(`^\\s*${comment}`).test(line))
    .join("\n");

test("the wizard actually consults the ownership guard before upgrading", () => {
  // composeProjectOwner is unit-tested in scripts/lib/upgrade.test.mjs, but a
  // tested predicate nobody calls protects nothing: deleting this call site
  // left every other test green. The failure it guards against is silent and
  // unrecoverable (recreating another install's project with this checkout's
  // SECRET_ENCRYPTION_KEY), so the wiring gets pinned too.
  const wizard = codeOf(read("scripts/setup/wizard.mjs"), "//");
  assert.match(
    wizard,
    /composeProjectOwner\(\s*configFiles/,
    "the upgrade path must resolve project ownership from the live probe",
  );
  assert.match(
    wizard,
    /kind === "probe-failed"/,
    "a probe that could not run must be refused, not treated as permission",
  );
});

test("the door-mismatch probe uses a docker ps template that actually works", () => {
  // Caught live, not by review: `docker ps --format` exposes .Labels as a
  // comma-joined STRING, so `index .Labels "k"` fails with "cannot index
  // slice/array with type string". Docker prints the error to stderr and the
  // probe's catch turns it into [], which callers read as "cannot tell" and
  // therefore "do not block". The credential-destroying door mismatch would
  // then sail straight through. `.Label "k"` is the verb that works.
  const detect = codeOf(read("scripts/setup/detect.mjs"), "//");
  assert.ok(
    detect.includes('{{.Label "com.docker.compose.project.config_files"}}'),
    "projectConfigFiles must read the label with .Label",
  );
  assert.doesNotMatch(
    detect,
    /index\s+\.Labels/,
    "index .Labels is a runtime error in docker ps templates",
  );
});

test("both doors read a pre-2.0 encryption key with the same command", () => {
  const command = read("scripts/setup/detect.mjs").match(
    /const READ_LEGACY_KEY =\s*'([^']+)'/,
  )?.[1];
  assert.ok(command, "READ_LEGACY_KEY not found in detect.mjs");
  assert.ok(read("scripts/install.sh").includes(`sh -c '${command}'`));
});

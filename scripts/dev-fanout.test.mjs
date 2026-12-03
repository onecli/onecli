import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { HOST_DEV_PACKAGES } from "./lib/dev-services.mjs";

// `pnpm dev` hands off to `turbo run dev`, which runs the `dev` task of EVERY
// package that defines one — so adding or renaming a script silently changes
// what the dev command starts.
//
// CI never launches `pnpm dev`, so nothing else can catch this class. This
// assertion is the guard: the fan-out must be exactly the declared set.

// Resolved from this file's location — never `git rev-parse`, which the
// pre-push hook's GIT_DIR poisons inside worktrees.
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const workspacePackages = () => {
  const names = [];
  for (const dir of ["apps", "packages"]) {
    const base = join(repoRoot, dir);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base)) {
      const manifest = join(base, entry, "package.json");
      if (!existsSync(manifest)) continue;
      names.push(JSON.parse(readFileSync(manifest, "utf8")));
    }
  }
  return names;
};

test("the dev fan-out is exactly the declared host services", () => {
  const withDev = workspacePackages()
    .filter((p) => p.scripts?.dev)
    .map((p) => p.name)
    .sort();

  // Anti-vacuous: an empty scan would "pass" while proving nothing.
  assert.ok(withDev.length >= 3, `found only ${withDev.length} dev scripts`);

  assert.deepEqual(
    withDev,
    [...HOST_DEV_PACKAGES].sort(),
    "a package gained or lost a `dev` script: `pnpm dev` now starts a " +
      "different set. Add it to HOST_DEV_PACKAGES if it really is a host " +
      "service, or give the script another name (see " +
      "scripts/lib/dev-services.mjs).",
  );
});

// The dev tasks list no environment names in turbo.json: `pnpm dev` runs turbo
// in loose mode, so each service sees the environment the launcher built. In
// strict mode an unlisted setting would silently vanish from the gateway.
test("pnpm dev runs turbo in loose env mode, and dev tasks list no names", () => {
  const launcher = readFileSync(join(repoRoot, "scripts", "dev.mjs"), "utf8");
  assert.match(launcher, /"--env-mode=loose"/);
  const turbo = JSON.parse(readFileSync(join(repoRoot, "turbo.json"), "utf8"));
  const devTasks = Object.entries(turbo.tasks).filter(
    ([name]) => name === "dev" || name.endsWith("#dev"),
  );
  assert.ok(devTasks.length >= 2, "expected the dev and gateway#dev tasks");
  for (const [name, task] of devTasks) {
    assert.equal(task.passThroughEnv, undefined, `${name} lists names`);
    assert.equal(task.cache, false, `${name} must stay uncached`);
  }
});

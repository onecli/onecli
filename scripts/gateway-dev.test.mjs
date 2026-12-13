import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  gatewayDevCommand,
  sharedStoreFrom,
  sharedStorePlan,
} from "./lib/gateway-dev.mjs";

// `pnpm dev` runs the gateway's `dev` script, apps/gateway/dev.mjs, which
// asks scripts/lib/gateway-dev.mjs which binary to run. The choice is the
// whole contract: the private workspace's binary wherever its folder exists,
// whatever the edition, so the open-source build always runs the public binary.

const PUBLIC = ["run", "--bin", "onecli-gateway"];
const PRIVATE = [
  "run",
  "--manifest-path",
  "private/Cargo.toml",
  "--target-dir",
  "target",
  "--bin",
  "onecli-gateway-cloud",
];

test("a checkout with the private folder runs the private workspace's binary", () => {
  const { args, reason } = gatewayDevCommand(true);
  assert.deepEqual(args, PRIVATE);
  assert.match(reason, /private workspace/);
});

test("a checkout without it (the open-source build) runs the public binary, and says why", () => {
  const { args, reason } = gatewayDevCommand(false);
  assert.deepEqual(args, PUBLIC);
  assert.match(reason, /no private\/ folder/);
});

test("the choice reads only the checkout, never the environment", () => {
  // One argument: an edition or licence variable can no longer pick a
  // binary that lacks the code it asks for.
  assert.equal(gatewayDevCommand.length, 1);
});

test("the gateway's dev script runs the launcher, and the launcher asks this module", () => {
  // Resolved from this file's location, never `git rev-parse` (the pre-push
  // hook's GIT_DIR breaks it inside worktrees).
  const root = fileURLToPath(new URL("..", import.meta.url));
  const pkg = JSON.parse(
    readFileSync(`${root}apps/gateway/package.json`, "utf8"),
  );
  assert.equal(pkg.scripts.dev, "node dev.mjs");
  const launcher = readFileSync(`${root}apps/gateway/dev.mjs`, "utf8");
  assert.match(
    launcher,
    /from "\.\.\/\.\.\/scripts\/lib\/gateway-dev\.mjs"/,
    "apps/gateway/dev.mjs must take its choice from scripts/lib/gateway-dev.mjs",
  );
});

test("shared store: the public build refuses a configured one, whatever the profile says", () => {
  for (const needsStore of [false, true])
    assert.equal(
      sharedStorePlan({ hasPrivate: false, needsStore, storeConfigured: true }),
      "refuse",
    );
});

test("shared store: the private build starts it when configured, and wherever the profile needs one", () => {
  assert.equal(
    sharedStorePlan({
      hasPrivate: true,
      needsStore: false,
      storeConfigured: true,
    }),
    "start",
  );
  assert.equal(
    sharedStorePlan({
      hasPrivate: true,
      needsStore: true,
      storeConfigured: false,
    }),
    "start",
  );
  assert.equal(
    sharedStorePlan({
      hasPrivate: true,
      needsStore: false,
      storeConfigured: false,
    }),
    "skip",
  );
  assert.equal(
    sharedStorePlan({
      hasPrivate: false,
      needsStore: false,
      storeConfigured: false,
    }),
    "skip",
  );
});

/** Stand-in names for the build's own settings. */
const own = { host: "OWN_HOST", port: "OWN_PORT" };

test("shared store: SHARED_STORE_URL names it on either build", () => {
  for (const hasPrivate of [false, true]) {
    assert.deepEqual(
      sharedStoreFrom({
        hasPrivate,
        env: { SHARED_STORE_URL: "redis://127.0.0.1:6541" },
        own,
      }),
      { host: "127.0.0.1", port: 6541 },
    );
    assert.deepEqual(
      sharedStoreFrom({
        hasPrivate,
        env: { SHARED_STORE_URL: "redis://[::1]" },
        own,
      }),
      { host: "::1", port: 6379 },
    );
  }
});

test("shared store: the old host settings count on the private build only", () => {
  const env = { OWN_HOST: "localhost", OWN_PORT: "6380" };
  assert.deepEqual(sharedStoreFrom({ hasPrivate: true, env, own }), {
    host: "localhost",
    port: 6380,
  });
  assert.equal(sharedStoreFrom({ hasPrivate: false, env, own }), null);
  assert.equal(
    sharedStoreFrom({
      hasPrivate: true,
      env: { SHARED_STORE_URL: " " },
      own,
    }),
    null,
  );
});

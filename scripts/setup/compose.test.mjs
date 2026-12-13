import { test } from "node:test";
import assert from "node:assert/strict";

import { upArgs } from "./compose.mjs";

// An upgrade from 2.x must not leave its retired services (runner,
// ssh-terminator, channel adapter) running: install.sh retires them with
// `down --remove-orphans`, and setup does it on `up`.
test("setup's up retires the services this release no longer has", () => {
  for (const mode of ["compose", "source"]) {
    const args = upArgs(mode);
    assert.deepEqual(args.slice(-3), ["up", "-d", "--remove-orphans"], mode);
    assert.ok(!args.includes("-v") && !args.includes("--volumes"), mode);
  }
});

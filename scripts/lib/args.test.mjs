import { test } from "node:test";
import assert from "node:assert/strict";

import { normalizeDevArgs } from "./args.mjs";

test("a leading -- from pnpm forwarding is stripped", () => {
  assert.deepEqual(normalizeDevArgs(["--", "--filter=@onecli/web"]), [
    "--filter=@onecli/web",
  ]);
  assert.deepEqual(normalizeDevArgs(["--filter=@onecli/web"]), [
    "--filter=@onecli/web",
  ]);
});

test("only ONE leading -- is stripped and plain runs stay untouched", () => {
  assert.deepEqual(normalizeDevArgs([]), []);
  // turbo still understands a later `--` as its own task-arg separator.
  assert.deepEqual(normalizeDevArgs(["--", "--", "--port=1"]), [
    "--",
    "--port=1",
  ]);
});

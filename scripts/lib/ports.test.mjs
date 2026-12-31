import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { portOwner } from "./ports.mjs";

/** portOwner's answer when `lsof` prints `output`. */
const ownerFrom = (output) => {
  const bin = mkdtempSync(join(tmpdir(), "ports-test-"));
  writeFileSync(join(bin, "lsof"), `#!/bin/sh\ncat <<'EOF'\n${output}\nEOF\n`, {
    mode: 0o755,
  });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    return portOwner(10254);
  } finally {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  }
};

test("the owner is the process on the listener's line", () => {
  assert.deepEqual(
    ownerFrom(
      [
        "COMMAND  PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
        "node    4242   me   23u  IPv4    0x1      0t0  TCP 127.0.0.1:10254 (LISTEN)",
      ].join("\n"),
    ),
    { command: "node", pid: "4242" },
  );
});

test("BusyBox's list of every open file names no owner", () => {
  assert.equal(
    ownerFrom("1\t/bin/busybox\t0\t/dev/null\n7\t/usr/bin/node\t1\tpipe:[42]"),
    null,
  );
});

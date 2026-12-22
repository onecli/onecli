// `pnpm dev` starts the gateway through this file: the `dev` script in
// package.json, run by turbo with the environment scripts/dev.mjs resolved.
// Which binary it runs is decided in scripts/lib/gateway-dev.mjs (the private
// workspace's binary when this checkout has one, the public binary
// otherwise); this file only starts cargo and waits.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { gatewayDevCommand } from "../../scripts/lib/gateway-dev.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const { args, reason } = gatewayDevCommand(
  existsSync(join(here, "private", "Cargo.toml")),
);
console.log(`gateway: ${reason}`);
const child = spawn("cargo", [...args, "--", ...process.argv.slice(2)], {
  cwd: here,
  stdio: "inherit",
});
child.on("error", (err) => {
  console.error(`gateway: could not start cargo (${err.message})`);
  process.exit(1);
});
// Ctrl-C reaches the whole process group, the gateway included, and the
// gateway treats a second signal as "exit now, skip the drain". So SIGINT is
// not passed on: this process only waits for the gateway to finish. A
// SIGTERM or SIGHUP sent to this process alone is passed on.
process.on("SIGINT", () => {});
for (const sig of ["SIGTERM", "SIGHUP"])
  process.on(sig, () => {
    try {
      child.kill(sig);
    } catch {}
  });
child.on("exit", (code, signal) =>
  process.exit(
    code ?? (signal ? 128 + (osConstants.signals[signal] ?? 15) : 0),
  ),
);

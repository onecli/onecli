import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onecliStandIn } from "./onecli-commands";

export interface ServedScriptRun {
  /** The script's exit code. */
  code: number | null;
  /** What a person saw: stdout and stderr together. */
  output: string;
  /** The stand-in CLI's calls, one per line, and what `login` was sent. */
  cli: string[];
  /** The home folder the script ran in. */
  home: string;
}

export interface ServedScriptOptions {
  /** Put the stand-in CLI where the real installer puts it. Default true. */
  cliInstalled?: boolean;
  /** The stand-in refuses the key, as the CLI does for one the server refuses. */
  refuseLogin?: boolean;
  /** Files to write under the home folder before the run, by relative path. */
  files?: Record<string, string>;
}

// ── Stand-in tools ─────────────────────────────────────────────────────────
//
// Every run gets the same four stand-ins, so they are written ONCE for a
// test file, by `prepareServedScriptStandIns()` in its `beforeAll`, and a run
// links to them. What differs between runs goes in through the environment
// (`ONECLI_STAND_IN_LOG`, `ONECLI_STAND_IN_REFUSE_LOGIN`).
//
// Why not four new files a run: macOS checks an executable file the first
// time it is run, and a file written a moment ago is new every time.
// Measured on a Mac with other work running, 30 runs each: the first run of
// a new two-line `#!/bin/sh` file took 331 ms and 413 ms at the median and
// up to 2402 ms, and a new file of the stand-in CLI's size 1186 ms at the
// median and up to 3143 ms. The same file run again took 6 to 12 ms, and so
// does a new symlink to it (7 ms). A run that paid that for `curl`,
// `docker` and `onecli` went past the 5 s a test has
// (`migrate-nanoclaw.test.ts`, 8.4 s). So the check is paid once, in the
// hook, and never in a case.
const STAND_INS = {
  curl: "#!/bin/sh\nexit 0\n",
  docker: "#!/bin/sh\nexit 1\n",
  systemctl: "#!/bin/sh\nexit 1\n",
  onecli: onecliStandIn(),
};
type StandIn = keyof typeof STAND_INS;
let standIns: string | undefined;
/** The home folder of every run since the stand-ins were prepared. */
const homes: string[] = [];

/**
 * Writes the stand-ins and runs each once. Call it in `beforeAll` of a test
 * file that uses `runServedScript`, with a hook timeout of 30 s: this is
 * where the system's check of a new file is paid. Calling it again does
 * nothing.
 */
export const prepareServedScriptStandIns = (): void => {
  if (standIns) return;
  const dir = mkdtempSync(join(tmpdir(), "onecli-served-script-tools-"));
  for (const [name, text] of Object.entries(STAND_INS)) {
    const file = join(dir, name);
    writeFileSync(file, text, { mode: 0o755 });
    // The first run. `version` is a command the stand-in CLI has, and the
    // other three take anything. Their exit codes are not what this is for.
    spawnSync(file, ["version"], {
      stdio: "ignore",
      env: { ONECLI_STAND_IN_LOG: "/dev/null" },
    });
  }
  standIns = dir;
};

/**
 * Removes what `prepareServedScriptStandIns()` wrote and the home folder of
 * every run since. For `afterAll`: a test reads `run.home` after its run, so
 * the homes are kept until the file is done and no longer.
 */
export const removeServedScriptStandIns = (): void => {
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
  if (standIns) rmSync(standIns, { recursive: true, force: true });
  standIns = undefined;
};

/**
 * Runs a shell script this API serves, as a person's `curl ... | sh` does,
 * in a new empty home with nothing of this machine on PATH but /usr/bin and
 * /bin. `curl`, `docker` and `systemctl` are stand-ins that reach nothing:
 * curl answers nothing with 0, the other two fail. `onecli` is the stand-in
 * of `onecliStandIn()`, which refuses what the real CLI refuses.
 *
 * `prepareServedScriptStandIns()` must have run first (in `beforeAll`).
 */
export const runServedScript = (
  script: string,
  options: ServedScriptOptions = {},
): ServedScriptRun => {
  // Checked before anything is made, so a refused run leaves no folder.
  if (!standIns) {
    throw new Error(
      "runServedScript: call prepareServedScriptStandIns() in beforeAll first",
    );
  }
  const tools = standIns;
  const home = mkdtempSync(join(tmpdir(), "onecli-served-script-"));
  homes.push(home);
  const shims = join(home, ".shims");
  const log = join(home, ".stand-in.log");
  mkdirSync(shims);
  const program = (dir: string, name: StandIn) => {
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(tools, name), join(dir, name));
  };
  program(shims, "curl");
  program(shims, "docker");
  program(shims, "systemctl");
  if (options.cliInstalled ?? true) {
    program(join(home, ".local", "bin"), "onecli");
  }
  for (const [path, text] of Object.entries(options.files ?? {})) {
    const file = join(home, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text);
  }
  const run = spawnSync("sh", [], {
    input: script,
    cwd: home,
    encoding: "utf8",
    env: {
      HOME: home,
      PATH: `${shims}:/usr/bin:/bin`,
      ONECLI_STAND_IN_LOG: log,
      ...(options.refuseLogin ? { ONECLI_STAND_IN_REFUSE_LOGIN: "1" } : {}),
    },
  });
  return {
    code: run.status,
    output: `${run.stdout}${run.stderr}`,
    cli: existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter(Boolean)
      : [],
    home,
  };
};

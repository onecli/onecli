import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Pins the free-disk action (.github/actions/free-disk). The stock runner
// has about 14 GB free, a job that builds the gateway needs about as much,
// and a full disk kills the linker. The action deletes preinstalled
// toolchains cheapest first and stops once the job's own need is met, so a
// job waits only for the room it uses.

const path = (rel) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const read = (rel) => readFileSync(path(rel), "utf8");

const ACTION = ".github/actions/free-disk/action.yml";

/** The action's shell, unindented. */
const actionScript = () => {
  const block = /^ {6}run: \|\n((?: {8}.*\n|\s*\n)+)/m.exec(read(ACTION))?.[1];
  assert.ok(block, `${ACTION}: no run block`);
  return block.replace(/^ {8}/gm, "");
};

/** The directories the action may delete, in its order. */
const actionDirs = () => {
  const list = /^dirs=\(\n((?: {2}\/\S+\n)+)\)$/m.exec(actionScript())?.[1];
  assert.ok(list, `${ACTION}: no dirs=( ... ) list`);
  return list.trim().split(/\s+/);
};

/**
 * Runs the action's real shell with `df` and `sudo` stubbed: the disk starts
 * with `avail` GB free and every deletion frees `freesEach` GB. Returns the
 * exit status, what it deleted and what it printed.
 */
const runAction = ({ need, avail, freesEach = 3 }) => {
  const dir = mkdtempSync(join(tmpdir(), "free-disk-"));
  const stubs = `
    echo ${avail} > "${dir}/avail"
    df() {
      if [ "$1" = -h ]; then echo "/dev/root 72G - $(cat "${dir}/avail")G"; return; fi
      [ "$*" = "--output=avail -BG /" ] || exit 99
      printf ' Avail\\n %sG\\n' "$(cat "${dir}/avail")"
    }
    sudo() {
      [ "$1 $2" = "rm -rf" ] && [ $# = 3 ] || exit 98
      echo "$3" >> "${dir}/removed"
      echo $(( $(cat "${dir}/avail") + ${freesEach} )) > "${dir}/avail"
    }
  `;
  // The shell GitHub runs a `shell: bash` step with.
  const run = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", "-c", stubs + actionScript()],
    { encoding: "utf8", env: { PATH: process.env.PATH, NEED_GB: need } },
  );
  const removedFile = join(dir, "removed");
  const removed = existsSync(removedFile)
    ? readFileSync(removedFile, "utf8").trim().split("\n")
    : [];
  rmSync(dir, { recursive: true });
  return { status: run.status, removed, out: run.stdout + run.stderr };
};

test("the free-disk action deletes only until the job's need is met", () => {
  const dirs = actionDirs();
  // The Android SDK is the slowest by far (12 GB in about 56 s): it goes
  // last, so only a job that needs nearly everything waits for it.
  assert.equal(dirs.at(-1), "/usr/local/lib/android");

  const enough = runAction({ need: 20, avail: 14 });
  assert.equal(enough.status, 0, enough.out);
  assert.deepEqual(enough.removed, dirs.slice(0, 2), "14 + 3 + 3 = 20 GB");

  const already = runAction({ need: 14, avail: 14 });
  assert.equal(already.status, 0, already.out);
  assert.deepEqual(already.removed, [], "the disk already had enough");
});

test("the free-disk action fails, with the numbers, when even deleting everything is not enough", () => {
  const dirs = actionDirs();
  const short = runAction({ need: 100, avail: 14 });
  assert.notEqual(short.status, 0);
  assert.deepEqual(short.removed, dirs);
  assert.match(
    short.out,
    new RegExp(
      `::error::${14 + 3 * dirs.length} GB free on /, the job needs 100 GB`,
    ),
  );
});

test("the free-disk action refuses a need that is not a whole number of GB", () => {
  for (const need of ["", "0", "20GB", "1.5", "-3", "$(id)"]) {
    const run = runAction({ need, avail: 14 });
    assert.notEqual(
      run.status,
      0,
      `need-gb ${JSON.stringify(need)} was accepted`,
    );
    assert.deepEqual(
      run.removed,
      [],
      `need-gb ${JSON.stringify(need)} deleted files`,
    );
    assert.match(run.out, /::error::need-gb must be a whole number of GB/);
  }
});

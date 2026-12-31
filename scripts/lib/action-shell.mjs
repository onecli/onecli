import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

// The actions in .github/actions keep their logic in a `run: |` block. Their
// tests run that block itself, so what a test proves is what CI runs.

/** The shell of an action's `run: |` block, unindented. */
export const actionShell = (name) => {
  const file = `.github/actions/${name}/action.yml`;
  const yml = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
  const block = /^ {6}run: \|\n((?: {8}.*\n|\s*\n)+)/m.exec(yml)?.[1];
  if (!block) throw new Error(`${file}: no run block`);
  return block.replace(/^ {8}/gm, "");
};

/** Runs a script as GitHub runs a `shell: bash` step, with only `env` and
 * the PATH set. Returns its exit status and all it printed. */
export const runShell = (script, env = {}) => {
  const run = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
    { encoding: "utf8", env: { PATH: process.env.PATH, ...env } },
  );
  return { status: run.status, out: run.stdout + run.stderr };
};

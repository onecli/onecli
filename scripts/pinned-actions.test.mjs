import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Every `uses:` in a workflow or a local composite action names a commit, not
// a tag. A tag can be moved to new code by whoever controls the action, and
// these jobs hold the release token, the registry login and the AWS role.
// Dependabot (.github/dependabot.yml) moves the pins. This file syncs: it
// reads only the files that exist, so the public repo's smaller set is fine.

const REPO = fileURLToPath(new URL("..", import.meta.url));

const PINNED = /^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40}$/;
const DOCKER = /^docker:\/\/[^\s@]+@sha256:[0-9a-f]{64}$/;

/** The workflow and composite action files under a repo root. */
export const actionFiles = (root) => {
  const files = [];
  const workflows = join(root, ".github/workflows");
  if (existsSync(workflows))
    for (const name of readdirSync(workflows).sort())
      if (/\.ya?ml$/.test(name)) files.push(join(".github/workflows", name));
  const actions = join(root, ".github/actions");
  if (existsSync(actions))
    for (const dir of readdirSync(actions).sort())
      for (const name of ["action.yml", "action.yaml"])
        if (existsSync(join(actions, dir, name)))
          files.push(join(".github/actions", dir, name));
  return files;
};

/** Every `uses:` that is neither local nor pinned, as `file:line: ref`. */
export const unpinned = (root) =>
  actionFiles(root).flatMap((file) =>
    readFileSync(join(root, file), "utf8")
      .split("\n")
      .flatMap((line, i) => {
        const m = /^\s*(?:-\s+)?uses:\s*["']?([^\s"'#]+)/.exec(line);
        if (!m) return [];
        const ref = m[1];
        if (ref.startsWith("./") || PINNED.test(ref) || DOCKER.test(ref))
          return [];
        return [`${file}:${i + 1}: ${ref}`];
      }),
  );

test("every action in the workflows and composite actions is pinned to a commit SHA", () => {
  assert.ok(actionFiles(REPO).length > 0, "found no workflow files to check");
  assert.deepEqual(
    unpinned(REPO),
    [],
    "pin each to the full commit SHA its tag points at, with the version in a trailing comment (uses: owner/repo@<sha> # v1.2.3)",
  );
});

test("the check sees a tag pin, and passes a SHA pin (planted control)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pinned-actions-"));
  try {
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    mkdirSync(join(dir, ".github/actions/setup"), { recursive: true });
    const sha = "d23441a48e516b6c34aea4fa41551a30e30af803";
    writeFileSync(
      join(dir, ".github/workflows/bad.yml"),
      "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v6\n      - uses: ./.github/actions/setup\n",
    );
    writeFileSync(
      join(dir, ".github/actions/setup/action.yml"),
      `runs:\n  steps:\n    - uses: "pnpm/action-setup@main"\n    - uses: docker://alpine:3\n`,
    );
    assert.deepEqual(unpinned(dir), [
      ".github/workflows/bad.yml:4: actions/checkout@v6",
      ".github/actions/setup/action.yml:3: pnpm/action-setup@main",
      ".github/actions/setup/action.yml:4: docker://alpine:3",
    ]);

    writeFileSync(
      join(dir, ".github/workflows/bad.yml"),
      `jobs:\n  a:\n    steps:\n      - uses: actions/checkout@${sha} # v6.1.0\n      - uses: github/codeql-action/init@${sha}\n`,
    );
    writeFileSync(
      join(dir, ".github/actions/setup/action.yml"),
      `runs:\n  steps:\n    - uses: docker://alpine@sha256:${"a".repeat(64)}\n`,
    );
    assert.deepEqual(unpinned(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

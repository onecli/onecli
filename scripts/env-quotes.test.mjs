// `pnpm run setup` and `pnpm dev`, run whole on an env file with a quote left
// open. Each runs from a copy of scripts/ in a temp folder, so the env file it
// finds is the test's own.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS = fileURLToPath(new URL(".", import.meta.url));

const SECRET = Buffer.alloc(32, 7).toString("base64");
const KEYS = [
  `SECRET_ENCRYPTION_KEY=${SECRET}`,
  "BETTER_AUTH_SECRET=fake-better-auth-secret",
  "GATEWAY_INTERNAL_SECRET=fake-gateway-secret",
  "CREDENTIAL_PEPPER_SECRET=fake-credential-pepper-of-32-characters",
  "POSTGRES_PASSWORD=fake-postgres-password",
  // Port 1: nothing listens there, so `pnpm dev` stops at its database check.
  "DATABASE_URL=postgresql://u:p@127.0.0.1:1/onecli",
].join("\n");
const UNCLOSED = `ONECLI_EXTERNAL_URL='http://10.0.0.5:10254\n${KEYS}\n# it's\n`;
const SWALLOWED = `ONECLI_EXTERNAL_URL='http://10.0.0.5:10254\n${KEYS}\n# admins'\n`;

// The wizard's prompts, answered by the test: $CHOICE at the first menu, the
// default at every other question.
const UI = `
const print = (text) => console.log(text);
export const log = { step: print, warn: print };
export const note = print;
export const outro = print;
export const spinner = () => ({ start: print, stop: print });
export const setAssumeYes = () => {};
export const askConfirm = async (q) => q.initialValue;
export const askText = async (q) => q.initialValue;
export const askSelect = async (q) =>
  q.options.some((o) => o.value === "reset") ? process.env.CHOICE : q.initialValue;
`;

const run = (t, { script, args = [], envPath, content, choice }) => {
  const root = mkdtempSync(join(tmpdir(), "onecli-env-quotes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(SCRIPTS, join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "scripts/setup/ui.mjs"), UI);
  mkdirSync(join(root, "docker"));
  mkdirSync(join(root, "bin"));
  // Docker answers that it is up and has no volumes, and refuses the rest, so
  // a run that gets past the env file ends at its first real use of docker.
  writeFileSync(
    join(root, "bin/docker"),
    '#!/bin/sh\n[ "$1" = info ] || [ "$1 $2" = "volume ls" ]\n',
    { mode: 0o755 },
  );
  const path = join(root, envPath);
  writeFileSync(path, content);
  const r = spawnSync(process.execPath, [join(root, script), ...args], {
    encoding: "utf8",
    env: { PATH: join(root, "bin"), HOME: root, CHOICE: choice },
    timeout: 30_000,
  });
  return {
    root,
    status: r.status,
    output: r.stdout + r.stderr,
    after: readFileSync(path, "utf8"),
  };
};

const setup = (t, choice, content) =>
  run(t, {
    script: "scripts/setup/index.mjs",
    args: ["--yes", "--bind=127.0.0.1", "--external-url=http://10.0.0.6:10254"],
    envPath: "docker/.env",
    content,
    choice,
  });

const dev = (t, content) =>
  run(t, { script: "scripts/dev.mjs", envPath: ".env", content });

const assertNoValue = (output) =>
  assert.ok(!output.includes("fake-") && !output.includes(SECRET), output);

for (const [name, content] of Object.entries({ UNCLOSED, SWALLOWED })) {
  for (const choice of ["keep", "upgrade", "review"])
    test(`setup, ${choice}, ${name}: names the line and changes nothing`, (t) => {
      const { status, output, after } = setup(t, choice, content);
      assert.equal(status, 1);
      assert.match(output, /line 1 \(ONECLI_EXTERNAL_URL\)/);
      assertNoValue(output);
      assert.equal(after, content);
    });

  test(`setup, reset, ${name}: archives the file and starts a new one`, (t) => {
    const { root, output, after } = setup(t, "reset", content);
    const docker = join(root, "docker");
    const backup = readdirSync(docker).find((f) => f.startsWith(".env.bak-"));
    assert.equal(readFileSync(join(docker, backup), "utf8"), content);
    assert.match(after, /^SECRET_ENCRYPTION_KEY=/m);
    assert.ok(!after.includes(SECRET));
    assertNoValue(output);
  });
}

test("pnpm dev stops on a swallowed key instead of creating it again", (t) => {
  const { status, output, after } = dev(t, SWALLOWED);
  assert.equal(status, 1);
  assert.match(output, /line 1 \(ONECLI_EXTERNAL_URL\)\. Nothing was changed/);
  assertNoValue(output);
  assert.equal(after, SWALLOWED);
});

test("pnpm dev warns about an unclosed quote and goes on", (t) => {
  const { output, after } = dev(t, UNCLOSED);
  assert.match(output, /never closes: line 1 \(ONECLI_EXTERNAL_URL\)/);
  assert.match(output, /Could not start postgres/);
  assertNoValue(output);
  assert.equal(after, UNCLOSED);
});

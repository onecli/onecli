import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  dockerInfoIsRootless,
  isLoopbackBind,
  ROOTLESS_LOOPBACK_WARNING,
  ROOTLESS_UNBOUND_HINT,
  rootlessLoopbackWarning,
  rootlessUnboundHint,
} from "./rootless-bind.mjs";

const linux = {
  platform: "linux",
  wsl: false,
  hasDocker0: false,
  rootless: true,
};

test("docker info: rootless is a positive marker, not the word in a denial", () => {
  assert.equal(dockerInfoIsRootless("Security Options:\n name=rootless\n"), true);
  assert.equal(dockerInfoIsRootless("rootlesskit\n"), true);
  assert.equal(dockerInfoIsRootless("rootless: true\n"), true);
  assert.equal(dockerInfoIsRootless("rootless: false\n"), false);
  assert.equal(
    dockerInfoIsRootless("rootless: false (rootlesskit not found)"),
    false,
  );
  assert.equal(
    dockerInfoIsRootless("Rootless: false (rootlesskit Not Found)"),
    false,
  );
  assert.equal(
    dockerInfoIsRootless("rootless: false (rootlesskit was not found)"),
    false,
  );
  assert.equal(
    dockerInfoIsRootless("rootless: false (RootlessKit Not Found)"),
    false,
  );
  assert.equal(
    dockerInfoIsRootless("rootless: false (rootlesskit not installed)"),
    false,
  );
  assert.equal(dockerInfoIsRootless("name=rootlesskit not found"), false);
  assert.equal(dockerInfoIsRootless("seccomp\n Profile: builtin\n"), false);
  assert.equal(dockerInfoIsRootless(""), false);
  assert.equal(dockerInfoIsRootless(undefined), false);
});

test("loopback matching folds case and takes all of 127.0.0.0/8", () => {
  for (const bind of [
    "localhost",
    "LOCALHOST",
    "LocalHost",
    "127.0.0.1",
    "127.0.0.5",
    "127.1.2.3",
    "::1",
    "[::1]",
  ])
    assert.equal(isLoopbackBind(bind), true, bind);
  for (const bind of [
    "0.0.0.0",
    "128.0.0.1",
    "126.0.0.1",
    "127.0.0",
    "12.7.0.0.1",
    "127.0.0.1x",
    "",
    undefined,
  ])
    assert.equal(isLoopbackBind(bind), false, bind);
});

test("loopback on rootless Linux without docker0 warns, and names no new bind", () => {
  for (const bind of [
    "127.0.0.1",
    "127.0.0.5",
    "localhost",
    "LOCALHOST",
    "::1",
    "[::1]",
  ]) {
    const text = rootlessLoopbackWarning({ ...linux, bind });
    assert.equal(text, ROOTLESS_LOOPBACK_WARNING, bind);
  }
  assert.match(ROOTLESS_LOOPBACK_WARNING, /will not change the bind to 0\.0\.0\.0/);
  assert.doesNotMatch(ROOTLESS_LOOPBACK_WARNING, /ONECLI_BIND_HOST=0\.0\.0\.0/);
});

test("any other host shape is silent", () => {
  const silent = [
    { ...linux, bind: "172.17.0.1" },
    { ...linux, bind: "0.0.0.0" },
    { ...linux, bind: "192.168.1.20" },
    { ...linux, bind: "" },
    { ...linux, hasDocker0: true, bind: "127.0.0.1" },
    { ...linux, rootless: false, bind: "127.0.0.1" },
    { ...linux, wsl: true, bind: "127.0.0.1" },
    { ...linux, platform: "darwin", bind: "127.0.0.1" },
    null,
  ];
  for (const facts of silent)
    assert.equal(rootlessLoopbackWarning(facts), null);
});

test("an undetectable bind on that host points at the doc and still refuses 0.0.0.0", () => {
  assert.equal(rootlessUnboundHint(linux), ROOTLESS_UNBOUND_HINT);
  assert.match(ROOTLESS_UNBOUND_HINT, /will not choose 0\.0\.0\.0/);
  assert.equal(rootlessUnboundHint({ ...linux, hasDocker0: true }), null);
  assert.equal(rootlessUnboundHint({ ...linux, rootless: false }), null);
});

test("install.sh carries the same two sentences", () => {
  const sh = readFileSync(new URL("../install.sh", import.meta.url), "utf8");
  assert.ok(sh.includes(ROOTLESS_LOOPBACK_WARNING));
  assert.ok(sh.includes(ROOTLESS_UNBOUND_HINT));
  assert.equal(sh.includes("ONECLI_BIND_HOST=0.0.0.0"), false);
});

test("the compose default stays loopback and says it is not rewritten", () => {
  const compose = readFileSync(
    new URL("../../docker/docker-compose.yml", import.meta.url),
    "utf8",
  );
  assert.match(
    compose,
    /\$\{ONECLI_BIND_HOST:-127\.0\.0\.1\}:\$\{ONECLI_GATEWAY_PORT:-10255\}:10255/,
  );
  assert.match(compose, /Nothing rewrites that default to\n# 0\.0\.0\.0\./);
});

test("self-hosting.md documents the pasta recipe and refuses a silent wildcard", () => {
  const doc = readFileSync(
    new URL("../../docs/self-hosting.md", import.meta.url),
    "utf8",
  );
  const section = doc.split("### Rootless containers")[1]?.split("### ")[0];
  assert.ok(section, "docs/self-hosting.md has no Rootless containers section");
  assert.match(section, /pasta:--map-host-loopback,169\.254\.1\.2/);
  assert.match(section, /never set `ONECLI_BIND_HOST` to\n`0\.0\.0\.0`/);
  assert.match(section, /Neither value is written unless you set it/);
  assert.match(section, /no `--network=pasta:` flag/);
  assert.match(section, /port 10256/);
  assert.match(section, /admin\nAPI/);
});

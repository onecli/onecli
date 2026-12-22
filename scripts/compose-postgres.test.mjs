// The bundled database is reachable only on the compose network. A published
// port lands on ONECLI_BIND_HOST, which on Linux is the docker0 bridge, so
// every container on the host (agents included) could log in to it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(join(REPO, rel), "utf8");

/** The lines of one top-level service block. */
const service = (compose, name) => {
  const lines = compose.split("\n");
  const start = lines.findIndex((l) => l === `  ${name}:`);
  assert.ok(start >= 0, `no ${name} service`);
  const end = lines.findIndex((l, i) => i > start && /^ {2}\S|^\S/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end);
};

const keys = (block) =>
  block.map((l) => l.match(/^ {4}([a-z_]+):/)?.[1]).filter(Boolean);

for (const file of [
  "docker/docker-compose.yml",
  "docker/docker-compose.legacy.yml",
]) {
  test(`${file}: postgres publishes no host port`, () => {
    assert.ok(!keys(service(read(file), "postgres")).includes("ports"));
  });
}

test("docker-compose.dev.yml: dev postgres publishes on 127.0.0.1 only", () => {
  const block = service(read("docker/docker-compose.dev.yml"), "postgres");
  const published = block.filter((l) => /^ {6}- ".*:5432"$/.test(l));
  assert.deepEqual(published, [
    '      - "127.0.0.1:${POSTGRES_PORT:-5432}:5432"',
  ]);
});

test("dev postgres is the main file's service plus its ports", () => {
  const strip = (block) => {
    const out = [];
    let inPorts = false;
    for (const l of block) {
      if (/^ {4}ports:/.test(l)) inPorts = true;
      else if (/^ {4}\S/.test(l)) inPorts = false;
      if (!inPorts && !/^\s*#/.test(l) && l.trim()) out.push(l);
    }
    return out;
  };
  assert.deepEqual(
    strip(service(read("docker/docker-compose.dev.yml"), "postgres")),
    strip(service(read("docker/docker-compose.yml"), "postgres")),
  );
});

test("agents are never handed the compose-network gateway name", () => {
  const compose = read("docker/docker-compose.yml");
  const line = compose.match(/^ {6}ONECLI_AGENT_PROXY_ADDRESS: (.*)$/m)?.[1];
  assert.ok(line);
  assert.doesNotMatch(line, /gateway:10255/);
  assert.match(
    line,
    /\$\{ONECLI_BIND_HOST:-127\.0\.0\.1\}:\$\{ONECLI_GATEWAY_PORT:-10255\}/,
  );
  assert.match(
    compose,
    /"\$\{ONECLI_BIND_HOST:-127\.0\.0\.1\}:\$\{ONECLI_GATEWAY_PORT:-10255\}:10255"/,
  );
});

test("docker-compose.dev.yml: dev redis publishes on 127.0.0.1 only", () => {
  const block = service(read("docker/docker-compose.dev.yml"), "redis");
  const published = block.filter((l) => /^ {6}- ".*:6379"$/.test(l));
  assert.deepEqual(published, [
    '      - "127.0.0.1:${SHARED_STORE_PORT:-6379}:6379"',
  ]);
});

// provisionEnv's networking half: the external-URL persist/freeze/hint logic
// and the bind/URL cross-check. Each case runs against a temp EnvFile
// pre-seeded with valid secrets so the docker-dependent branch (the
// legacy-volume probe) never runs.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { EnvFile } from "../lib/env-file.mjs";
import {
  externalUrlProblem,
  provisionEnv,
  refuseOpenQuotes,
  resolveDisplayUrls,
} from "./steps.mjs";
import { pgVolumeName } from "./detect.mjs";

const VALID_KEY = Buffer.alloc(32, 7).toString("base64");
const SEED_SECRETS = [
  `SECRET_ENCRYPTION_KEY=${VALID_KEY}`,
  "BETTER_AUTH_SECRET=seeded-better-auth-secret",
  "GATEWAY_INTERNAL_SECRET=seeded-gateway-secret",
];
const SEED = [
  ...SEED_SECRETS,
  "POSTGRES_PASSWORD=seeded-postgres-password",
].join("\n");

const makeEnv = (extraLines = []) => {
  const dir = mkdtempSync(join(tmpdir(), "onecli-steps-test-"));
  const path = join(dir, ".env");
  writeFileSync(path, [SEED, ...extraLines].join("\n") + "\n");
  const env = new EnvFile(path, { label: "steps.test" });
  return { dir, env };
};

test("persists an explicit --external-url, slashes stripped", async () => {
  const { dir, env } = makeEnv();
  await provisionEnv(env, {
    bind: "127.0.0.1",
    externalUrl: "http://192.168.1.20:10254/",
  });
  assert.equal(env.get("ONECLI_EXTERNAL_URL"), "http://192.168.1.20:10254");
  rmSync(dir, { recursive: true, force: true });
});

test("refuses an invalid --external-url with a SetupError", async () => {
  const { dir, env } = makeEnv();
  await assert.rejects(
    () => provisionEnv(env, { bind: "127.0.0.1", externalUrl: "no-scheme" }),
    /http:\/\/ or https:\/\//,
  );
  rmSync(dir, { recursive: true, force: true });
});

test("freezes the URL from a non-loopback bind", async () => {
  const { dir, env } = makeEnv();
  await provisionEnv(env, { bind: "172.17.0.1" });
  assert.equal(env.get("ONECLI_EXTERNAL_URL"), "http://172.17.0.1:10254");
  rmSync(dir, { recursive: true, force: true });
});

test("a loopback bind gets the hint stub, which a later run self-upgrades", async () => {
  const { dir, env } = makeEnv();
  await provisionEnv(env, { bind: "127.0.0.1" });
  assert.equal(env.get("ONECLI_EXTERNAL_URL"), undefined);
  env.save();

  // The stub self-documents; a later upsert un-comments it in place.
  const reread = new EnvFile(env.path, { label: "steps.test" });
  reread.upsert("ONECLI_EXTERNAL_URL", "http://192.168.1.20:10254");
  assert.equal(reread.get("ONECLI_EXTERNAL_URL"), "http://192.168.1.20:10254");
  rmSync(dir, { recursive: true, force: true });
});

test("keep-existing: a configured URL survives a re-run with a different flag", async () => {
  const { dir, env } = makeEnv([
    "ONECLI_EXTERNAL_URL=http://kept.example:10254",
  ]);
  await provisionEnv(env, {
    bind: "127.0.0.1",
    externalUrl: "http://other.example:10254",
  });
  assert.equal(env.get("ONECLI_EXTERNAL_URL"), "http://kept.example:10254");
  rmSync(dir, { recursive: true, force: true });
});

test("an existing APP_URL alias suppresses freeze and hint", async () => {
  const { dir, env } = makeEnv(["APP_URL=https://kept.example"]);
  await provisionEnv(env, { bind: "172.17.0.1" });
  assert.equal(env.get("ONECLI_EXTERNAL_URL"), undefined);
  rmSync(dir, { recursive: true, force: true });
});

test("externalUrlProblem accepts plain origins and rejects the traps", () => {
  assert.equal(externalUrlProblem("http://192.168.1.20:10254"), undefined);
  assert.equal(externalUrlProblem("https://onecli.example.com/"), undefined);
  assert.match(externalUrlProblem("onecli.example.com"), /http:\/\//);
  assert.match(externalUrlProblem("http://0.0.0.0:10254"), /bind address/);
  assert.match(externalUrlProblem("https://x.example/sub"), /subpath/);
});

test("resolveDisplayUrls derives ports mode from the canonical URL", async () => {
  const { dir, env } = makeEnv([
    "ONECLI_EXTERNAL_URL=http://192.0.2.10:24812",
    "ONECLI_API_PORT=24813",
    "ONECLI_GATEWAY_PORT=24814",
  ]);
  assert.deepEqual(resolveDisplayUrls(env), {
    external: "http://192.0.2.10:24812",
    api: "http://192.0.2.10:24813",
    gateway: "http://192.0.2.10:24814",
  });
  rmSync(dir, { recursive: true, force: true });
});

test("resolveDisplayUrls: https means proxy mode; a bare alias never derives", async () => {
  const { dir, env } = makeEnv([
    "ONECLI_EXTERNAL_URL=https://onecli.example.com",
  ]);
  assert.deepEqual(resolveDisplayUrls(env), {
    external: "https://onecli.example.com",
    api: "https://onecli.example.com",
    gateway: "https://onecli.example.com/gw",
  });
  rmSync(dir, { recursive: true, force: true });

  const alias = makeEnv(["APP_URL=https://dashboard.example.com"]);
  assert.deepEqual(resolveDisplayUrls(alias.env), {
    external: "https://dashboard.example.com",
    api: "http://localhost:10256",
    gateway: "http://localhost:10255",
  });
  rmSync(alias.dir, { recursive: true, force: true });
});

const bareEnv = () => {
  const dir = mkdtempSync(join(tmpdir(), "onecli-steps-test-"));
  const path = join(dir, ".env");
  writeFileSync(path, SEED_SECRETS.join("\n") + "\n");
  return { dir, env: new EnvFile(path, { label: "steps.test" }) };
};

test("a new install gets a generated database password, never the default", async () => {
  const { dir, env } = bareEnv();
  await provisionEnv(env, { bind: "127.0.0.1", databaseExists: () => false });
  const pw = env.get("POSTGRES_PASSWORD");
  assert.match(pw, /^[0-9a-f]{48}$/);
  assert.notEqual(pw, "onecli");
  rmSync(dir, { recursive: true, force: true });
});

test("a database made before keeps the password it was made with", async () => {
  const { dir, env } = bareEnv();
  await provisionEnv(env, { bind: "127.0.0.1", databaseExists: () => true });
  assert.equal(env.get("POSTGRES_PASSWORD"), "onecli");
  rmSync(dir, { recursive: true, force: true });
});

test("the database probe names the compose project's volume", async () => {
  const { dir, env } = bareEnv();
  env.upsert("COMPOSE_PROJECT_NAME", "acme");
  let probed = "";
  await provisionEnv(env, {
    bind: "127.0.0.1",
    databaseExists: (volume) => {
      probed = volume;
      return true;
    },
  });
  assert.equal(probed, "acme_pgdata");
  assert.equal(pgVolumeName({}, undefined), "onecli_pgdata");
  assert.equal(
    pgVolumeName({ COMPOSE_PROJECT_NAME: "shell" }, "file"),
    "shell_pgdata",
  );
  rmSync(dir, { recursive: true, force: true });
});

test("a set database password is never replaced", async () => {
  const { dir, env } = makeEnv();
  await provisionEnv(env, {
    bind: "127.0.0.1",
    databaseExists: () => assert.fail("must not probe"),
  });
  assert.equal(env.get("POSTGRES_PASSWORD"), "seeded-postgres-password");
  rmSync(dir, { recursive: true, force: true });
});

// The comments setup writes hold apostrophes, so one unclosed quote above them
// used to swallow the secrets between: setup made new ones and printed the old.
test("an unclosed quote above a file setup wrote hides none of its secrets", async () => {
  const { dir, env } = bareEnv();
  await provisionEnv(env, { bind: "127.0.0.1", databaseExists: () => false });
  env.save();
  const written = readFileSync(env.path, "utf8");
  writeFileSync(
    env.path,
    `ONECLI_EXTERNAL_URL='http://10.0.0.5:10254\n${written}`,
  );

  const broken = new EnvFile(env.path);
  for (const key of ["SECRET_ENCRYPTION_KEY", "POSTGRES_PASSWORD"])
    assert.equal(broken.get(key), env.get(key));
  assert.throws(() => refuseOpenQuotes(broken), {
    name: "SetupError",
    message: /line 1 \(ONECLI_EXTERNAL_URL\)/,
  });
  rmSync(dir, { recursive: true, force: true });
});

test("setup refuses a value that swallowed its settings, and prints no value", () => {
  const { dir, env } = makeEnv([
    "NOTE='x",
    "ONECLI_SETUP_MODE=source",
    "# for the admins'",
    "ONECLI_EXTERNAL_URL='http://10.0.0.5:10254",
    "OTHER_SECRET=fake-secret",
    "# for the admins'",
  ]);
  assert.throws(
    () => refuseOpenQuotes(env),
    ({ message, hints }) => {
      assert.match(message, /line 5 \(NOTE\), line 8 \(ONECLI_EXTERNAL_URL\)/);
      assert.doesNotMatch(
        [message, ...hints].join(),
        /fake-secret|10\.0\.0\.5/,
      );
      return true;
    },
  );
  rmSync(dir, { recursive: true, force: true });
});

test("setup accepts closed quotes and a multi-line value that is not its own", () => {
  const { dir, env } = makeEnv([
    "ONECLI_EXTERNAL_URL='http://10.0.0.5:10254' # the office's address",
    'CERT="-----BEGIN',
    "ab/c=",
    '-----END"',
  ]);
  refuseOpenQuotes(env);
  rmSync(dir, { recursive: true, force: true });
});

test("agents get the bind address on Linux, never the compose-network name", async (t) => {
  for (const [bind, want] of [
    ["172.17.0.1", "172.17.0.1:10255"],
    ["192.168.1.20", "192.168.1.20:10255"],
    ["127.0.0.1", undefined],
    ["0.0.0.0", undefined],
  ]) {
    await t.test(bind, async () => {
      const { dir, env } = makeEnv();
      await provisionEnv(env, { bind });
      assert.equal(env.get("ONECLI_AGENT_PROXY_ADDRESS"), want);
      rmSync(dir, { recursive: true, force: true });
    });
  }
});

test("the agent address follows a custom gateway port and keeps a set one", async () => {
  const custom = makeEnv(["ONECLI_GATEWAY_PORT=24814"]);
  await provisionEnv(custom.env, { bind: "172.17.0.1" });
  assert.equal(
    custom.env.get("ONECLI_AGENT_PROXY_ADDRESS"),
    "172.17.0.1:24814",
  );
  rmSync(custom.dir, { recursive: true, force: true });

  const kept = makeEnv(["ONECLI_AGENT_PROXY_ADDRESS=agents.example:10255"]);
  await provisionEnv(kept.env, { bind: "172.17.0.1" });
  assert.equal(
    kept.env.get("ONECLI_AGENT_PROXY_ADDRESS"),
    "agents.example:10255",
  );
  rmSync(kept.dir, { recursive: true, force: true });
});

// An IPv6 bind: every URL setup writes brackets it, and agents get a name,
// since agent.env and the connect script take host:port with a name or an
// IPv4 address only.
test("an IPv6 bind writes bracketed URLs and gives agents the URL's name", async () => {
  const named = makeEnv();
  await provisionEnv(named.env, {
    bind: "2001:db8::20",
    externalUrl: "http://onecli.example:10254",
  });
  assert.equal(named.env.get("ONECLI_BIND_HOST"), "2001:db8::20");
  assert.equal(
    named.env.get("ONECLI_AGENT_PROXY_ADDRESS"),
    "onecli.example:10255",
  );
  rmSync(named.dir, { recursive: true, force: true });

  const frozen = makeEnv();
  await assert.rejects(
    () => provisionEnv(frozen.env, { bind: "2001:db8::20" }),
    /IPv6 address/,
  );
  // The URL it froze before refusing parses, so a re-run with a name works.
  const url = new URL(frozen.env.get("ONECLI_EXTERNAL_URL"));
  assert.equal(url.hostname, "[2001:db8::20]");
  assert.equal(url.port, "10254");
  rmSync(frozen.dir, { recursive: true, force: true });

  const set = makeEnv(["ONECLI_AGENT_PROXY_ADDRESS=agents.example:10255"]);
  await provisionEnv(set.env, { bind: "2001:db8::20" });
  assert.equal(
    set.env.get("ONECLI_AGENT_PROXY_ADDRESS"),
    "agents.example:10255",
  );
  rmSync(set.dir, { recursive: true, force: true });
});

test("an IPv6 loopback or wildcard bind keeps the compose default for agents", async (t) => {
  for (const bind of ["::1", "[::1]", "::", "[::]"]) {
    await t.test(bind, async () => {
      const { dir, env } = makeEnv();
      await provisionEnv(env, { bind });
      assert.equal(env.get("ONECLI_AGENT_PROXY_ADDRESS"), undefined);
      rmSync(dir, { recursive: true, force: true });
    });
  }
});

test("resolveDisplayUrls brackets an IPv6 URL, and never shows a bind", async () => {
  const { dir, env } = makeEnv([
    "ONECLI_BIND_HOST=2001:db8::20",
    "ONECLI_EXTERNAL_URL=http://[2001:db8::20]:10254",
  ]);
  const urls = resolveDisplayUrls(env);
  assert.equal(urls.external, "http://[2001:db8::20]:10254");
  assert.equal(urls.api, "http://[2001:db8::20]:10256");
  rmSync(dir, { recursive: true, force: true });

  // A bind alone is where ports publish, not an address: the running stack
  // advertises localhost, so the success note does too.
  const bare = makeEnv(["ONECLI_BIND_HOST=172.17.0.1"]);
  assert.deepEqual(resolveDisplayUrls(bare.env), {
    external: "http://localhost:10254",
    api: "http://localhost:10256",
    gateway: "http://localhost:10255",
  });
  rmSync(bare.dir, { recursive: true, force: true });
});

// An upgrade of a 2.x install on an IPv6 bind: its file has the bind and
// no agent address. Setup must never write the unbracketed address the api
// refuses to start with; it gives agents the URL's name, or stops before
// anything is saved, so the running install stays up.
test("upgrading an IPv6 install never writes an address the api refuses", async () => {
  const named = makeEnv([
    "ONECLI_BIND_HOST=2001:db8::20",
    "ONECLI_EXTERNAL_URL=http://onecli.example:10254",
  ]);
  await provisionEnv(named.env, {});
  assert.equal(
    named.env.get("ONECLI_AGENT_PROXY_ADDRESS"),
    "onecli.example:10255",
  );
  rmSync(named.dir, { recursive: true, force: true });

  const bare = makeEnv([
    "ONECLI_BIND_HOST=2001:db8::20",
    "ONECLI_EXTERNAL_URL=http://[2001:db8::20]:10254",
  ]);
  const before = readFileSync(join(bare.dir, ".env"), "utf8");
  await assert.rejects(() => provisionEnv(bare.env, {}), /IPv6 address/);
  assert.equal(bare.env.get("ONECLI_AGENT_PROXY_ADDRESS"), undefined);
  assert.equal(readFileSync(join(bare.dir, ".env"), "utf8"), before);
  rmSync(bare.dir, { recursive: true, force: true });
});

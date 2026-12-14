// install.sh's networking provisioning, driven through its hidden hooks
// (--provision-url-env writes to $HOME/.onecli/.env with no Docker;
// --print-resolved prints the addresses the stack would advertise). Each
// case runs against a scratch HOME, so nothing touches a real install.

import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

const SCRIPT = new URL("./install.sh", import.meta.url).pathname;

const run = (args, env = {}) => {
  const home = mkdtempSync(join(tmpdir(), "onecli-install-test-"));
  const result = { home, envPath: join(home, ".onecli", ".env") };
  try {
    result.stdout = execFileSync("sh", [SCRIPT, ...args], {
      env: { PATH: process.env.PATH, HOME: home, ...env },
      encoding: "utf8",
    });
    result.status = 0;
  } catch (err) {
    result.status = err.status;
    result.stdout = err.stdout ?? "";
    result.stderr = err.stderr ?? "";
  }
  return result;
};

const readEnv = (r) => readFileSync(r.envPath, "utf8");

test("provision persists the detected bind host (the revert trap is dead)", () => {
  const r = run(["--provision-url-env"], { ONECLI_BIND_HOST: "172.17.0.1" });
  assert.equal(r.status, 0);
  assert.match(readEnv(r), /^ONECLI_BIND_HOST=172\.17\.0\.1$/m);
  rmSync(r.home, { recursive: true, force: true });
});

test("a non-loopback bind freezes ONECLI_EXTERNAL_URL with the frozen comment", () => {
  const r = run(["--provision-url-env"], { ONECLI_BIND_HOST: "10.0.0.5" });
  assert.equal(r.status, 0);
  const env = readEnv(r);
  assert.match(env, /^# Frozen at install/m);
  assert.match(env, /^ONECLI_EXTERNAL_URL=http:\/\/10\.0\.0\.5:10254$/m);
  rmSync(r.home, { recursive: true, force: true });
});

test("the frozen URL honors a custom app port", () => {
  const r = run(["--provision-url-env"], {
    ONECLI_BIND_HOST: "10.0.0.5",
    ONECLI_APP_PORT: "24812",
  });
  assert.match(readEnv(r), /^ONECLI_EXTERNAL_URL=http:\/\/10\.0\.0\.5:24812$/m);
  rmSync(r.home, { recursive: true, force: true });
});

test("a loopback bind writes only the commented hint, never a pinned value", () => {
  const r = run(["--provision-url-env"], { ONECLI_BIND_HOST: "127.0.0.1" });
  const env = readEnv(r);
  assert.match(env, /^# ONECLI_EXTERNAL_URL=http:\/\/localhost:10254$/m);
  assert.doesNotMatch(env, /^ONECLI_EXTERNAL_URL=/m);
  rmSync(r.home, { recursive: true, force: true });
});

test("an exported ONECLI_EXTERNAL_URL is validated and persisted, slashes stripped", () => {
  const r = run(["--provision-url-env"], {
    ONECLI_BIND_HOST: "127.0.0.1",
    ONECLI_EXTERNAL_URL: "https://onecli.example.com//",
  });
  assert.equal(r.status, 0);
  assert.match(
    readEnv(r),
    /^ONECLI_EXTERNAL_URL=https:\/\/onecli\.example\.com$/m,
  );
  rmSync(r.home, { recursive: true, force: true });
});

test("validation refuses a scheme-less URL, naming the fix", () => {
  const r = run(["--provision-url-env"], {
    ONECLI_BIND_HOST: "127.0.0.1",
    ONECLI_EXTERNAL_URL: "onecli.example.com",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /http:\/\/ or https:\/\//);
  rmSync(r.home, { recursive: true, force: true });
});

test("validation refuses a wildcard bind address as the URL", () => {
  const r = run(["--provision-url-env"], {
    ONECLI_BIND_HOST: "127.0.0.1",
    ONECLI_EXTERNAL_URL: "http://0.0.0.0:10254",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /bind address/);
  rmSync(r.home, { recursive: true, force: true });
});

test("validation refuses a URL with a path", () => {
  const r = run(["--provision-url-env"], {
    ONECLI_BIND_HOST: "127.0.0.1",
    ONECLI_EXTERNAL_URL: "https://onecli.example.com/sub",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /path or query/);
  rmSync(r.home, { recursive: true, force: true });
});

test("keep-existing on re-run: neither the URL nor the bind is rewritten", () => {
  const r = run(["--provision-url-env"], { ONECLI_BIND_HOST: "10.0.0.5" });
  const first = readEnv(r);
  // Second run with a different exported bind: the persisted decision wins.
  execFileSync("sh", [SCRIPT, "--provision-url-env"], {
    env: { PATH: process.env.PATH, HOME: r.home },
    encoding: "utf8",
  });
  assert.equal(readEnv(r), first);
  rmSync(r.home, { recursive: true, force: true });
});

test("an existing APP_URL alias suppresses the freeze (operator already chose)", () => {
  const home = mkdtempSync(join(tmpdir(), "onecli-install-test-"));
  mkdirSync(join(home, ".onecli"), { recursive: true });
  writeFileSync(
    join(home, ".onecli", ".env"),
    "APP_URL=https://kept.example\n",
  );
  execFileSync("sh", [SCRIPT, "--provision-url-env"], {
    env: { PATH: process.env.PATH, HOME: home, ONECLI_BIND_HOST: "10.0.0.5" },
    encoding: "utf8",
  });
  const env = readFileSync(join(home, ".onecli", ".env"), "utf8");
  assert.doesNotMatch(env, /^ONECLI_EXTERNAL_URL=/m);
  rmSync(home, { recursive: true, force: true });
});

test("--print-resolved derives ports-mode addresses from the canonical URL", () => {
  const r = run(["--print-resolved"], {
    ONECLI_BIND_HOST: "127.0.0.1",
    ONECLI_EXTERNAL_URL: "http://192.0.2.10:24812",
    ONECLI_API_PORT: "24813",
    ONECLI_GATEWAY_PORT: "24814",
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^external=http:\/\/192\.0\.2\.10:24812$/m);
  assert.match(r.stdout, /^api=http:\/\/192\.0\.2\.10:24813$/m);
  assert.match(r.stdout, /^gateway=http:\/\/192\.0\.2\.10:24814$/m);
  rmSync(r.home, { recursive: true, force: true });
});

test("--print-resolved: https means proxy mode with the /gw suffix", () => {
  const r = run(["--print-resolved"], {
    ONECLI_BIND_HOST: "127.0.0.1",
    ONECLI_EXTERNAL_URL: "https://onecli.example.com",
  });
  assert.match(r.stdout, /^api=https:\/\/onecli\.example\.com$/m);
  assert.match(r.stdout, /^gateway=https:\/\/onecli\.example\.com\/gw$/m);
  rmSync(r.home, { recursive: true, force: true });
});

test("--print-resolved: a bare APP_URL alias never derives the other origins", () => {
  const r = run(["--print-resolved"], {
    ONECLI_BIND_HOST: "127.0.0.1",
    APP_URL: "https://dashboard.example.com",
  });
  assert.match(r.stdout, /^external=https:\/\/dashboard\.example\.com$/m);
  assert.match(r.stdout, /^api=http:\/\/localhost:10256$/m);
  rmSync(r.home, { recursive: true, force: true });
});

test("the success output never prints the retired ONECLI_URL label", () => {
  const script = readFileSync(SCRIPT, "utf8");
  assert.ok(
    !/ONECLI_URL:/.test(script),
    "install.sh must not echo ONECLI_URL:",
  );
});

test("wildcard and loopback-family binds never freeze a canonical URL", () => {
  // The same never-seeds rule as the resolver/wizard/gateway mirrors: a
  // frozen http://0.0.0.0 line would fail the resolver's boot validation
  // and crash-loop the stack with the bad line persisted.
  for (const bind of ["0.0.0.0", "::", "localhost", "::1"]) {
    const r = run(["--provision-url-env"], { ONECLI_BIND_HOST: bind });
    const env = readEnv(r);
    assert.doesNotMatch(
      env,
      /^ONECLI_EXTERNAL_URL=/m,
      `bind ${bind} must not freeze`,
    );
    assert.match(env, /^# ONECLI_EXTERNAL_URL=http:\/\/localhost:10254$/m);
    rmSync(r.home, { recursive: true, force: true });
  }
});

test("--print-resolved never displays a bind as the address", () => {
  // The stack never reads a URL from the bind, so the success block does not
  // either: a LAN or wildcard bind alone shows the localhost default.
  for (const bind of ["0.0.0.0", "172.17.0.1"]) {
    const r = run(["--print-resolved"], { ONECLI_BIND_HOST: bind });
    assert.match(r.stdout, /^external=http:\/\/localhost:10254$/m, bind);
    assert.match(r.stdout, /^gateway=http:\/\/localhost:10255$/m, bind);
    rmSync(r.home, { recursive: true, force: true });
  }
});

test("--print-compose-url routes pre-2.0 to legacy and everything else to split", () => {
  const legacy = ["1", "1.45", "1.45.0", "v1.44.2"];
  const split = ["2", "2.1.0", "v2.1.0", "latest", ""];
  for (const v of legacy) {
    const r = run(["--print-compose-url"], { ONECLI_VERSION: v });
    assert.match(r.stdout, /docker-compose\.legacy\.yml/, `version ${v}`);
    rmSync(r.home, { recursive: true, force: true });
  }
  for (const v of split) {
    const r = run(["--print-compose-url"], { ONECLI_VERSION: v });
    assert.doesNotMatch(r.stdout, /legacy/, `version ${v}`);
    rmSync(r.home, { recursive: true, force: true });
  }
});

/** A `docker` on PATH that answers `volume inspect` with `code`. */
const stubDocker = (code) => {
  const bin = mkdtempSync(join(tmpdir(), "onecli-docker-stub-"));
  writeFileSync(join(bin, "docker"), `#!/bin/sh\nexit ${code}\n`, {
    mode: 0o755,
  });
  return { bin, PATH: `${bin}:${process.env.PATH}` };
};

test("a new install gets a generated database password, never the default", () => {
  const docker = stubDocker(1);
  const r = run(["--provision-postgres-password"], { PATH: docker.PATH });
  assert.equal(r.status, 0);
  const pw = readEnv(r).match(/^POSTGRES_PASSWORD=(.*)$/m)?.[1];
  assert.match(pw, /^[0-9a-f]{48}$/);
  rmSync(r.home, { recursive: true, force: true });
  rmSync(docker.bin, { recursive: true, force: true });
});

test("an existing database keeps its password, and a set one is never replaced", () => {
  const docker = stubDocker(0);
  const r = run(["--provision-postgres-password"], { PATH: docker.PATH });
  assert.equal(r.status, 0);
  assert.match(readEnv(r), /^POSTGRES_PASSWORD=onecli$/m);

  writeFileSync(r.envPath, "POSTGRES_PASSWORD=kept\n");
  execFileSync("sh", [SCRIPT, "--provision-postgres-password"], {
    env: { PATH: docker.PATH, HOME: r.home },
  });
  assert.equal(readEnv(r), "POSTGRES_PASSWORD=kept\n");
  rmSync(r.home, { recursive: true, force: true });
  rmSync(docker.bin, { recursive: true, force: true });
});

test("install.sh hands agents the bind address on Linux only", () => {
  for (const [bind, want] of [
    ["172.17.0.1", "172.17.0.1:10255"],
    ["10.0.0.5", "10.0.0.5:10255"],
    ["127.0.0.1", null],
  ]) {
    const r = run(["--provision-url-env"], { ONECLI_BIND_HOST: bind });
    assert.equal(r.status, 0);
    const got =
      readEnv(r).match(/^ONECLI_AGENT_PROXY_ADDRESS=(.*)$/m)?.[1] ?? null;
    assert.equal(got, want, bind);
    rmSync(r.home, { recursive: true, force: true });
  }
  const port = run(["--provision-url-env"], {
    ONECLI_BIND_HOST: "172.17.0.1",
    ONECLI_GATEWAY_PORT: "24814",
  });
  assert.match(
    readEnv(port),
    /^ONECLI_AGENT_PROXY_ADDRESS=172\.17\.0\.1:24814$/m,
  );
  rmSync(port.home, { recursive: true, force: true });
});

// An IPv6 bind: every URL install.sh writes or shows brackets it, and agents
// get a host name, since they take host:port with a name or an IPv4 address.
test("an IPv6 bind writes and shows bracketed URLs", () => {
  const r = run(["--provision-url-env"], {
    ONECLI_BIND_HOST: "2001:db8::20",
    ONECLI_EXTERNAL_URL: "http://onecli.example:10254",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    readEnv(r),
    /^ONECLI_AGENT_PROXY_ADDRESS=onecli\.example:10255$/m,
  );
  rmSync(r.home, { recursive: true, force: true });

  // The URL install writes for that bind shows bracketed everywhere.
  const shown = run(["--print-resolved"], {
    ONECLI_BIND_HOST: "2001:db8::20",
    ONECLI_EXTERNAL_URL: "http://[2001:db8::20]:10254",
  });
  assert.match(shown.stdout, /^external=http:\/\/\[2001:db8::20\]:10254$/m);
  assert.match(shown.stdout, /^api=http:\/\/\[2001:db8::20\]:10256$/m);
  assert.match(shown.stdout, /^gateway=http:\/\/\[2001:db8::20\]:10255$/m);
  rmSync(shown.home, { recursive: true, force: true });
});

test("an IPv6 bind with no host name refuses, after freezing a URL that parses", () => {
  const r = run(["--provision-url-env"], { ONECLI_BIND_HOST: "2001:db8::20" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /IPv6 address/);
  const env = readEnv(r);
  assert.match(env, /^ONECLI_EXTERNAL_URL=http:\/\/\[2001:db8::20\]:10254$/m);
  assert.doesNotMatch(env, /^ONECLI_AGENT_PROXY_ADDRESS=/m);
  rmSync(r.home, { recursive: true, force: true });

  // A set agent address is kept, and the install goes on.
  const set = run(["--provision-url-env"], {
    ONECLI_BIND_HOST: "2001:db8::20",
    ONECLI_AGENT_PROXY_ADDRESS: "agents.example:10255",
  });
  assert.equal(set.status, 0, set.stderr);
  rmSync(set.home, { recursive: true, force: true });
});

/**
 * A PATH that runs the whole install offline. `docker` logs each call and
 * reports a running stack when `running`; its `compose pull` exits with
 * `pullCode`. `curl` writes a stub compose file, and `lsof` finds no port
 * taken. `steps()` lists the compose subcommands in the order they ran.
 */
const stubUpdate = ({ running, pullCode }) => {
  const bin = mkdtempSync(join(tmpdir(), "onecli-update-stub-"));
  const log = join(bin, "docker.log");
  writeFileSync(
    join(bin, "docker"),
    [
      "#!/bin/sh",
      `echo "$*" >> "${log}"`,
      'case "$*" in',
      `  "ps -aq"*) ${running ? "echo deadbeef; " : ""}exit 0 ;;`,
      '  "volume inspect"*) exit 1 ;;',
      `  *" pull") exit ${pullCode} ;;`,
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "curl"),
    '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && printf "services: {}\\n" > "$2"; shift; done\n',
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "lsof"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const steps = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .map((line) => line.split(" "))
      .filter((words) => words[0] === "compose" && words[1] === "-p")
      .map((words) => words[5]);
  return { bin, PATH: `${bin}:${process.env.PATH}`, steps };
};

test("a failed pull exits before it stops a running install", () => {
  const stub = stubUpdate({ running: true, pullCode: 1 });
  const r = run([], { PATH: stub.PATH, ONECLI_BIND_HOST: "127.0.0.1" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Failed to pull OneCLI images/);
  assert.deepEqual(stub.steps(), ["pull"]);
  rmSync(r.home, { recursive: true, force: true });
  rmSync(stub.bin, { recursive: true, force: true });
});

test("an update pulls, then stops the running stack, then starts it", () => {
  const stub = stubUpdate({ running: true, pullCode: 0 });
  const r = run([], { PATH: stub.PATH, ONECLI_BIND_HOST: "127.0.0.1" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(stub.steps(), ["pull", "down", "up"]);
  rmSync(r.home, { recursive: true, force: true });
  rmSync(stub.bin, { recursive: true, force: true });
});

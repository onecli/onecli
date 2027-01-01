// install.sh's networking provisioning, driven through its hidden hooks
// (--provision-url-env writes to $HOME/.onecli/.env with no Docker;
// --print-resolved prints the addresses the stack would advertise), and its
// upgrade of a database from before 3.2 (--upgrade-database and
// --fix-gateway-data-owner, against a stub docker on PATH). The last tests
// run a whole install or update, on stubs. Each case runs against a scratch
// HOME, so nothing touches a real install.

import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { ROOTLESS_LOOPBACK_WARNING } from "./setup/rootless-bind.mjs";

const SCRIPT = new URL("./install.sh", import.meta.url).pathname;

const run = (args, env = {}, envFile) => {
  const home = mkdtempSync(join(tmpdir(), "onecli-install-test-"));
  if (envFile !== undefined) {
    mkdirSync(join(home, ".onecli"));
    writeFileSync(join(home, ".onecli", ".env"), envFile);
  }
  const { status, stdout, stderr } = spawnSync("sh", [SCRIPT, ...args], {
    env: { PATH: process.env.PATH, HOME: home, ...env },
    encoding: "utf8",
  });
  return {
    home,
    envPath: join(home, ".onecli", ".env"),
    status,
    stdout,
    stderr,
  };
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

test("a .env with no trailing newline keeps its last line", () => {
  for (const last of [
    "SECRET_ENCRYPTION_KEY=kept",
    "ONECLI_BIND_HOST=10.0.0.5",
  ]) {
    const home = mkdtempSync(join(tmpdir(), "onecli-install-test-"));
    const envPath = join(home, ".onecli", ".env");
    mkdirSync(join(home, ".onecli"), { recursive: true });
    writeFileSync(envPath, last);
    execFileSync("sh", [SCRIPT, "--provision-url-env"], {
      env: { PATH: process.env.PATH, HOME: home, ONECLI_BIND_HOST: "10.0.0.5" },
      encoding: "utf8",
    });
    assert.equal(readFileSync(envPath, "utf8").split("\n")[0], last);
    rmSync(home, { recursive: true, force: true });
  }
});

test("the commented hint starts on its own line after a last line with no newline", () => {
  const home = mkdtempSync(join(tmpdir(), "onecli-install-test-"));
  const envPath = join(home, ".onecli", ".env");
  mkdirSync(join(home, ".onecli"), { recursive: true });
  writeFileSync(envPath, "ONECLI_BIND_HOST=127.0.0.1\n# my note");
  execFileSync("sh", [SCRIPT, "--provision-url-env"], {
    env: { PATH: process.env.PATH, HOME: home },
    encoding: "utf8",
  });
  const lines = readFileSync(envPath, "utf8").split("\n");
  assert.equal(lines[1], "# my note");
  assert.match(lines[2], /^# The URL people open OneCLI at/);
  rmSync(home, { recursive: true, force: true });
});

test("an empty .env gets no blank first line", () => {
  const home = mkdtempSync(join(tmpdir(), "onecli-install-test-"));
  const envPath = join(home, ".onecli", ".env");
  mkdirSync(join(home, ".onecli"), { recursive: true });
  writeFileSync(envPath, "");
  execFileSync("sh", [SCRIPT, "--provision-url-env"], {
    env: { PATH: process.env.PATH, HOME: home, ONECLI_BIND_HOST: "10.0.0.5" },
    encoding: "utf8",
  });
  assert.match(
    readFileSync(envPath, "utf8"),
    /^ONECLI_BIND_HOST=10\.0\.0\.5\n/,
  );
  rmSync(home, { recursive: true, force: true });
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
 * An `lsof`, `ss` and `netstat` on PATH that print the given text, so the
 * machine's own listeners never decide a test. All exit 0, as BusyBox's lsof
 * does whatever it finds. One left out prints nothing.
 */
const stubPortTools = (output) => {
  const bin = mkdtempSync(join(tmpdir(), "onecli-port-stub-"));
  for (const tool of ["lsof", "ss", "netstat"]) {
    writeFileSync(
      join(bin, tool),
      `#!/bin/sh\ncat <<'EOF'\n${output[tool] ?? ""}\nEOF\n`,
      { mode: 0o755 },
    );
  }
  return { bin, PATH: `${bin}:${process.env.PATH}` };
};

test("a port counts as taken when any tool names a listener on it", () => {
  const busyboxLsof = "1\t/bin/busybox\t0\t/dev/null";
  const cases = [
    {
      name: "lsof names it",
      output: {
        lsof: "node 4242 me 23u IPv4 0x1 0t0 TCP 127.0.0.1:10254 (LISTEN)",
      },
      expected: "yes",
    },
    {
      name: "another user's, which lsof leaves out and ss names",
      output: { ss: "LISTEN 0 4096 172.17.0.1:10254 0.0.0.0:*" },
      expected: "yes",
    },
    {
      name: "Alpine, where only netstat names it",
      output: {
        lsof: busyboxLsof,
        netstat: "tcp        0      0 :::10254       :::*       LISTEN      ",
      },
      expected: "yes",
    },
    {
      name: "Alpine, with nothing on it",
      output: { lsof: busyboxLsof },
      expected: "no",
    },
    {
      name: "a listener on a longer port that starts with the same digits",
      port: "1025",
      output: { netstat: "tcp 0 0 0.0.0.0:10254 0.0.0.0:* LISTEN" },
      expected: "no",
    },
  ];
  for (const { name, port = "10254", output, expected } of cases) {
    const tools = stubPortTools(output);
    const r = run(["--print-port-in-use", port], { PATH: tools.PATH });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), expected, name);
    rmSync(r.home, { recursive: true, force: true });
    rmSync(tools.bin, { recursive: true, force: true });
  }
});

test("only 3.2 and later (and latest) refuse a database the vault move skipped", () => {
  const cases = {
    latest: "yes",
    "3.3.1": "yes",
    "3.2.0": "yes",
    "v3.2": "yes",
    3: "yes",
    "4.0.0": "yes",
    "3.1.0": "no",
    "3.0": "no",
    "2.20.0": "no",
    1.45: "no",
    "v1.44.2": "no",
  };
  for (const [version, expected] of Object.entries(cases)) {
    const r = run(["--print-needs-moved-database"], {
      ONECLI_VERSION: version,
    });
    assert.equal(r.stdout.trim(), expected, version);
    rmSync(r.home, { recursive: true, force: true });
  }
});

/**
 * A `docker` and a `curl` on PATH that act out an install's database.
 * `docker` logs each call (with the ONECLI_VERSION it ran under) to
 * calls.log and answers the database's questions from the fixture: `tables`
 * is the to_regclass row (migrations|vaults|profiles), `anyTable` whether
 * the schema holds any table (asked only with no migrations table),
 * `applied` whether the 3.2 migration ran, `unmoved` the vaults with no
 * profile.
 * Once the vault move has run, `after` (a moved database by default)
 * answers instead.
 */
const stubDatabase = (fixture) => {
  const bin = mkdtempSync(join(tmpdir(), "onecli-db-stub-"));
  const log = join(bin, "calls.log");
  const marker = join(bin, "moved");
  const after = fixture.after ?? { tables: "t|t|t", unmoved: 0 };
  const answers = (f) => `case "$sql" in
      *to_regclass*) echo "${f.tables}" ;;
      *pg_tables*) echo "sql:any-table" >> "${log}"; echo "${f.anyTable ?? "f"}" ;;
      *_prisma_migrations*) echo "${f.applied ?? 0}" ;;
      *access_profile_vaults*) echo "sql:unmoved" >> "${log}"; echo "${f.unmoved ?? 0}" ;;
      *'"vaults"'*) echo "sql:vaults" >> "${log}"; echo "${f.unmoved ?? 0}" ;;
    esac`;
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "ONECLI_VERSION=\${ONECLI_VERSION:-} $*" >> "${log}"
case "$*" in
  *"exec -T postgres"*)
    sql=$(cat)
    if [ -f "${marker}" ]; then
    ${answers(after)}
    else
    ${answers(fixture)}
    fi
    ;;
  *"vault-move.mjs"*) echo "agents moved: 2"; : > "${marker}"; exit ${fixture.move ?? 0} ;;
  *"up -d --wait api"*) exit ${fixture.apiUp ?? 0} ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    http*) echo "curl $1" >> "${log}" ;;
  esac
  shift
done
echo "services: {}" > "$out"
`,
    { mode: 0o755 },
  );
  const calls = () => readFileSync(log, "utf8").trim().split("\n");
  return { bin, PATH: `${bin}:${process.env.PATH}`, calls };
};

const stepCalls = (calls) =>
  calls.filter((line) => line.startsWith("ONECLI_VERSION=3.1.0 "));

test("a database past the 3.2 migration, moved, or empty skips the vault move", () => {
  for (const fixture of [
    { tables: "t|t|t", applied: 1 },
    { tables: "t|t|t", applied: 0, unmoved: 0 },
    { tables: "f|f|f", anyTable: "f" },
  ]) {
    const db = stubDatabase(fixture);
    const r = run(["--upgrade-database"], { PATH: db.PATH });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /Moving it to vaults/);
    assert.deepEqual(stepCalls(db.calls()), [], JSON.stringify(fixture));
    assert.ok(!db.calls().some((c) => c.startsWith("curl ")));
    rmSync(r.home, { recursive: true, force: true });
    rmSync(db.bin, { recursive: true, force: true });
  }
});

test("a database from before 3.0 steps through 3.1.0 and its vault move, then cleans up", () => {
  // No vaults table yet: 1.x named them projects, 2.x workspaces.
  const db = stubDatabase({ tables: "t|f|f", applied: 0 });
  const r = run(["--upgrade-database"], {
    PATH: db.PATH,
    ONECLI_VERSION: "3.3.1",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Moving it to vaults with 3\.1\.0 first/);
  assert.match(r.stdout, /agents moved: 2/);
  assert.match(r.stdout, /Vaults moved\./);
  const calls = db.calls();
  // Before 3.0 there are no vaults to count: the only count is the check
  // after the move.
  const moveAt = calls.findIndex((c) => c.includes("vault-move.mjs"));
  assert.deepEqual(
    calls.filter((c, i) => c.startsWith("sql:") && i < moveAt),
    [],
  );
  assert.ok(calls.slice(moveAt).includes("sql:unmoved"));
  assert.ok(
    calls.includes(
      "curl https://raw.githubusercontent.com/onecli/onecli/bd105989a1bb92aeccbc6cd914eaf9909fc59c40/docker/docker-compose.yml",
    ),
  );
  const move = join(r.home, ".onecli", "docker-compose.vault-move.yml");
  assert.deepEqual(
    stepCalls(calls).map((c) => c.replace(`-f ${move} `, "")),
    [
      "ONECLI_VERSION=3.1.0 compose -p onecli pull migrations api",
      "ONECLI_VERSION=3.1.0 compose -p onecli up -d --wait api",
      "ONECLI_VERSION=3.1.0 compose -p onecli exec -T api node apps/api-server/dist/vault-move.mjs --apply",
      "ONECLI_VERSION=3.1.0 compose -p onecli down",
    ],
  );
  assert.throws(() => readFileSync(move));
  rmSync(r.home, { recursive: true, force: true });
  rmSync(db.bin, { recursive: true, force: true });
});

test("a 3.0 database whose vaults never moved takes the step too", () => {
  for (const [tables, query] of [
    ["t|t|t", "sql:unmoved"],
    ["t|t|f", "sql:vaults"],
  ]) {
    const db = stubDatabase({ tables, applied: 0, unmoved: 1 });
    const r = run(["--upgrade-database"], { PATH: db.PATH });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(db.calls().includes(query), tables);
    assert.equal(stepCalls(db.calls()).length, 4, tables);
    rmSync(r.home, { recursive: true, force: true });
    rmSync(db.bin, { recursive: true, force: true });
  }
});

test("a database from before the migration history takes the step too", () => {
  // Early 1.x: tables, but no _prisma_migrations. 3.2 and later would
  // baseline it (P3005) and then refuse its unmoved vaults.
  const db = stubDatabase({ tables: "f|f|f", anyTable: "t" });
  const r = run(["--upgrade-database"], {
    PATH: db.PATH,
    ONECLI_VERSION: "3.3.1",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Moving it to vaults with 3\.1\.0 first/);
  assert.match(r.stdout, /Vaults moved\./);
  const calls = db.calls();
  const moveAt = calls.findIndex((c) => c.includes("vault-move.mjs"));
  const askedAt = calls.indexOf("sql:any-table");
  assert.ok(askedAt >= 0 && askedAt < moveAt, "asked before the move");
  assert.equal(stepCalls(calls).length, 4);
  rmSync(r.home, { recursive: true, force: true });
  rmSync(db.bin, { recursive: true, force: true });
});

test("a move that refuses stops the upgrade at 3.1.0, saying how to run it", () => {
  const db = stubDatabase({ tables: "t|f|f", move: 1 });
  const r = run(["--upgrade-database"], { PATH: db.PATH });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /The vault move did not finish/);
  assert.match(r.stderr, /ONECLI_VERSION=3\.1\.0 sh/);
  assert.doesNotMatch(r.stdout, /Vaults moved/);
  assert.match(stepCalls(db.calls()).at(-1), / down$/);
  assert.throws(() =>
    readFileSync(join(r.home, ".onecli", "docker-compose.vault-move.yml")),
  );
  rmSync(r.home, { recursive: true, force: true });
  rmSync(db.bin, { recursive: true, force: true });
});

test("a move that leaves a vault without a profile still stops the upgrade", () => {
  const db = stubDatabase({
    tables: "t|f|f",
    after: { tables: "t|t|t", unmoved: 1 },
  });
  const r = run(["--upgrade-database"], { PATH: db.PATH });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /The vault move did not finish/);
  assert.doesNotMatch(r.stdout, /Vaults moved/);
  assert.ok(db.calls().includes("sql:unmoved"));
  rmSync(r.home, { recursive: true, force: true });
  rmSync(db.bin, { recursive: true, force: true });
});

test("3.1.0 failing to start stops the upgrade before any move", () => {
  const db = stubDatabase({ tables: "t|f|f", apiUp: 1 });
  const r = run(["--upgrade-database"], { PATH: db.PATH });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /OneCLI 3\.1\.0 did not start/);
  assert.ok(!db.calls().some((c) => c.includes("vault-move.mjs")));
  rmSync(r.home, { recursive: true, force: true });
  rmSync(db.bin, { recursive: true, force: true });
});

test("a database that cannot be read stops the upgrade instead of guessing", () => {
  for (const fixture of [
    { tables: "ERROR" },
    { tables: "f|f|f", anyTable: "ERROR" },
    { tables: "t|t|t", applied: "ERROR" },
    { tables: "t|t|t", unmoved: "ERROR" },
  ]) {
    const db = stubDatabase(fixture);
    const r = run(["--upgrade-database"], { PATH: db.PATH });
    assert.equal(r.status, 1, JSON.stringify(fixture));
    assert.match(r.stderr, /Could not read the database/);
    assert.deepEqual(stepCalls(db.calls()), []);
    rmSync(r.home, { recursive: true, force: true });
    rmSync(db.bin, { recursive: true, force: true });
  }
});

test("the gateway's files are checked with the target gateway image, as root", () => {
  const db = stubDatabase({ tables: "f|f|f" });
  const r = run(["--fix-gateway-data-owner"], {
    PATH: db.PATH,
    ONECLI_VERSION: "3.3.1",
  });
  assert.equal(r.status, 0, r.stderr);
  const log = db.calls().join("\n");
  assert.match(
    log,
    /run --rm --user 0 --entrypoint sh -v onecli_app-data:\/app\/data ghcr\.io\/onecli\/onecli-gateway:3\.3\.1 -c /,
  );
  assert.match(log, /find "\$d" ! -user onecli/);
  assert.match(log, /chown -R onecli:onecli "\$d"/);
  rmSync(r.home, { recursive: true, force: true });
  rmSync(db.bin, { recursive: true, force: true });

  // No data volume yet (a fresh install): nothing runs.
  const none = stubDocker(1);
  const fresh = run(["--fix-gateway-data-owner"], { PATH: none.PATH });
  assert.equal(fresh.status, 0);
  rmSync(fresh.home, { recursive: true, force: true });
  rmSync(none.bin, { recursive: true, force: true });
});

/**
 * A PATH that runs the whole install offline. `docker` logs each call, reports
 * a running stack when `running` (until `down`), and keeps the volumes named.
 * The requested version's `compose pull` exits with `pullCode`, 3.1.0's with
 * `movePullCode`, and `docker volume ls` with `lsCode`. Reading a pre-2.0
 * volume runs the script's own command on a folder that stands in for it, then
 * exits with `runCode` when set. The folder holds `key` in the key's file, or
 * a folder by that name, which is there and cannot be read, when `unreadable`.
 * With a database volume, its
 * postgres answers `tables` (see stubDatabase) once `up` or while the old
 * stack runs, unless `askable` is false, when only a started one answers.
 * `curl` writes a stub compose file and exits with `curlCode` for 3.1.0's.
 * The port tools find nothing. `steps()` lists the compose subcommands in the
 * order they ran, 3.1.0's with a "3.1.0 " in front, the database's questions
 * left out.
 */
const stubUpdate = ({
  running,
  pullCode = 0,
  volumes = [],
  tables = "t|t|t",
  applied = 1,
  askable = true,
  movePullCode = 0,
  curlCode = 0,
  lsCode = 0,
  key,
  unreadable = false,
  runCode = 0,
}) => {
  const bin = mkdtempSync(join(tmpdir(), "onecli-update-stub-"));
  const data = join(bin, "data");
  const keyFile = join(data, "secret-encryption-key");
  mkdirSync(data);
  if (unreadable) mkdirSync(keyFile);
  else if (key !== undefined) writeFileSync(keyFile, key);
  const log = join(bin, "docker.log");
  const up = join(bin, "up");
  const postgres = join(bin, "postgres");
  const moved = join(bin, "moved");
  if (running) writeFileSync(up, "");
  if (running && askable) writeFileSync(postgres, "");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
case "$*" in
  *"exec -T postgres"*)
    [ -f "${postgres}" ] || { echo 'service "postgres" is not running' >&2; exit 1; }
    sql=$(cat)
    case "$sql" in
      *to_regclass*) if [ -f "${moved}" ]; then echo "t|t|t"; else echo "${tables}"; fi ;;
      *_prisma_migrations*) echo "${applied}" ;;
      *) echo 0 ;;
    esac
    exit 0 ;;
esac
case "$*" in
  *vault-move.yml*) echo "3.1.0 $*" >> "${log}" ;;
  *) echo "$*" >> "${log}" ;;
esac
case "$*" in
  "ps -"*) [ -f "${up}" ] && echo deadbeef; exit 0 ;;
  "volume ls"*) [ ${lsCode} -eq 0 ] || exit ${lsCode}; printf '%s\\n' ${volumes.join(" ")} ;;
  "volume inspect"*) case " ${volumes.join(" ")} " in *" $3 "*) exit 0 ;; esac; exit 1 ;;
  "run "*"_app-data:/data:ro"*)
    for last in "$@"; do :; done
    sh -c "$(printf '%s' "$last" | sed 's#/data#${data}#g')"
    code=$?
    [ ${runCode} -eq 0 ] || exit ${runCode}
    exit $code ;;
  *vault-move.yml*" pull "*) exit ${movePullCode} ;;
  *" pull") exit ${pullCode} ;;
  *" down"*) rm -f "${up}" "${postgres}" ;;
  *"vault-move.mjs"*) : > "${moved}" ;;
  *" up "*) : > "${up}"; : > "${postgres}" ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
for a in "$@"; do case "$a" in *bd105989*) [ ${curlCode} -eq 0 ] || exit ${curlCode} ;; esac; done
while [ $# -gt 0 ]; do [ "$1" = -o ] && printf "services: {}\\n" > "$2"; shift; done
`,
    { mode: 0o755 },
  );
  for (const tool of ["lsof", "ss", "netstat"])
    writeFileSync(join(bin, tool), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const steps = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .map((line) => line.match(/^(3\.1\.0 )?compose -p \S+ -f \S+ (\S+)/))
      .filter(Boolean)
      .map(([, step = "", command]) => `${step}${command}`);
  const volumeRead = () => readFileSync(log, "utf8").includes(":/data:ro");
  return { bin, PATH: `${bin}:${process.env.PATH}`, steps, volumeRead };
};

/**
 * A whole install or update against a stub, on top of `envFile` when given:
 * what it did, with its scratch files gone.
 */
const update = ({ envFile, ...fixture }) => {
  const stub = stubUpdate(fixture);
  const r = run(
    [],
    { PATH: stub.PATH, ONECLI_BIND_HOST: "127.0.0.1" },
    envFile,
  );
  const env = readEnv(r);
  const key = env.match(/^SECRET_ENCRYPTION_KEY=(.*)$/m)?.[1];
  const leftover = existsSync(
    join(r.home, ".onecli", "docker-compose.vault-move.yml"),
  );
  const steps = stub.steps();
  const volumeRead = stub.volumeRead();
  rmSync(r.home, { recursive: true, force: true });
  rmSync(stub.bin, { recursive: true, force: true });
  return { ...r, key, leftover, steps, volumeRead };
};

test("a failed pull exits before it stops a running install", () => {
  const r = update({ running: true, pullCode: 1 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Failed to pull OneCLI images/);
  assert.match(r.stderr, /Your running OneCLI was not stopped/);
  assert.deepEqual(r.steps, ["pull"]);
});

test("a failed pull with nothing running does not speak of a running install", () => {
  const r = update({ running: false, pullCode: 1 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Failed to pull OneCLI images/);
  assert.doesNotMatch(r.stderr, /not stopped/);
  assert.deepEqual(r.steps, ["pull"]);
});

test("an update pulls, then stops the running stack, then starts it", () => {
  const r = update({ running: true });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.steps, ["pull", "down", "up"]);
});

test("an update with a current database checks it after the stop, and fetches no 3.1.0", () => {
  const r = update({ running: true, volumes: ["onecli_pgdata"] });
  assert.equal(r.status, 0, r.stderr);
  // The first `up` is the database alone, for the check.
  assert.deepEqual(r.steps, ["pull", "down", "up", "up"]);
});

const OLD_DATABASE = {
  running: true,
  volumes: ["onecli_pgdata"],
  tables: "t|f|f",
  applied: 0,
};

test("an update from before 3.2 has every image before it stops anything", () => {
  const r = update(OLD_DATABASE);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.steps, [
    "pull",
    "3.1.0 pull",
    "down",
    "up",
    "3.1.0 up",
    "3.1.0 exec",
    "3.1.0 down",
    "up",
  ]);
  assert.ok(!r.leftover);
});

test("failing to fetch 3.1.0 leaves an install from before 3.2 running", () => {
  for (const failure of [{ movePullCode: 1 }, { curlCode: 22 }]) {
    const r = update({ ...OLD_DATABASE, ...failure });
    assert.equal(r.status, 1, JSON.stringify(failure));
    assert.match(r.stderr, /Failed to (pull|download) the .*3\.1\.0/);
    assert.match(r.stderr, /Your running OneCLI was not stopped/);
    assert.ok(!r.steps.includes("down"), r.steps.join());
    assert.ok(!r.leftover);
  }
});

test("a database that cannot be asked before the stop is asked after it", () => {
  const r = update({ ...OLD_DATABASE, askable: false });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.steps, [
    "pull",
    "down",
    "up",
    "3.1.0 pull",
    "3.1.0 up",
    "3.1.0 exec",
    "3.1.0 down",
    "up",
  ]);
  assert.doesNotMatch(r.stderr, /not running/);
});

test("an unreadable pre-2.0 key stops the update before anything else changes", () => {
  const r = update({
    ...OLD_DATABASE,
    volumes: ["onecli_pgdata", "onecli_app-data"],
    runCode: 125,
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No new key was made/);
  assert.match(r.stderr, /Your running OneCLI was not stopped/);
  assert.equal(r.key, undefined);
  assert.deepEqual(r.steps, []);
});

const FAKE_KEY = Buffer.alloc(32, 9).toString("base64");

test("a pre-2.0 volume's encryption key is carried over, and never printed", () => {
  const r = update({ volumes: ["onecli_app-data"], key: `${FAKE_KEY}\n` });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.key, FAKE_KEY);
  assert.ok(!(r.stdout + r.stderr).includes(FAKE_KEY));
});

test("a new encryption key is made only when no volume holds one", () => {
  for (const [volumes, reads, key] of [
    [["onecli_app-data"], true],
    // An empty file is no key: those images made a new one over it too.
    [["onecli_app-data"], true, ""],
    [["old_onecli_app-data"], false],
    [[], false],
  ]) {
    const r = update({ volumes, key });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(Buffer.from(r.key, "base64").length, 32);
    assert.equal(r.volumeRead, reads, volumes.join());
  }
});

test("a volume that could not be read stops the install and writes no key", () => {
  for (const fixture of [
    { volumes: ["onecli_app-data"], runCode: 125 },
    { volumes: ["onecli_app-data"], unreadable: true },
    // The key came out before the failure: still not a key to trust.
    { volumes: ["onecli_app-data"], key: FAKE_KEY, runCode: 1 },
    { lsCode: 1 },
  ]) {
    const r = update(fixture);
    assert.equal(r.status, 1, JSON.stringify(fixture));
    assert.match(r.stderr, /Could not check the Docker volume onecli_app-data/);
    assert.ok(!(r.stdout + r.stderr).includes(FAKE_KEY));
    assert.equal(r.key, undefined);
    assert.deepEqual(r.steps, []);
  }
});

test("an encryption key already in the .env is kept, and the volume not read", () => {
  const r = update({
    volumes: ["onecli_app-data"],
    key: `${FAKE_KEY}\n`,
    envFile: "SECRET_ENCRYPTION_KEY=kept\n",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.key, "kept");
  assert.ok(!r.volumeRead);
});

const stubRootlessTools = ({ docker = false, podman = false }) => {
  const bin = mkdtempSync(join(tmpdir(), "onecli-rootless-stub-"));
  const write = (name, body) =>
    writeFileSync(join(bin, name), body, { mode: 0o755 });
  // PATH is this directory alone, so the stubs cannot fall through to the
  // host's docker or podman. The shell tools are whatever `command -v` finds.
  const tool = (name) =>
    execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
  symlinkSync(tool("sh"), join(bin, "sh"));
  symlinkSync(tool("grep"), join(bin, "grep"));
  symlinkSync(tool("tr"), join(bin, "tr"));
  write("uname", "#!/bin/sh\necho Linux\n");
  write(
    "ip",
    `#!/bin/sh
if [ "$SHOW_DOCKER0" = 1 ]; then
  echo "    inet 172.17.0.1/16 scope global docker0"
  exit 0
fi
exit 1
`,
  );
  if (docker)
    write(
      "docker",
      `#!/bin/sh
case "$*" in
  info) printf '%s\\n' "$DOCKER_INFO"; exit 0 ;;
esac
exit 0
`,
    );
  if (podman)
    write(
      "podman",
      `#!/bin/sh
printf '%s\\n' "$PODMAN_ROOTLESS"
exit 0
`,
    );
  return bin;
};

const rootlessWarning = (env, tools) => {
  const bin = stubRootlessTools(tools);
  const r = run(["--print-rootless-warning"], { PATH: bin, ...env });
  rmSync(r.home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
  return r;
};

test("install.sh warns for loopback on rootless Linux and keeps the sentence", () => {
  const r = rootlessWarning(
    {
      ONECLI_BIND_HOST: "127.0.0.1",
      DOCKER_INFO: "Security Options:\n name=rootless",
    },
    { docker: true },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), ROOTLESS_LOOPBACK_WARNING);
});

test("install.sh stays quiet unless the bind is loopback on rootless Linux without docker0", () => {
  const quiet = [
    rootlessWarning(
      {
        ONECLI_BIND_HOST: "172.17.0.1",
        DOCKER_INFO: "name=rootless",
      },
      { docker: true },
    ),
    rootlessWarning(
      {
        ONECLI_BIND_HOST: "0.0.0.0",
        DOCKER_INFO: "name=rootless",
      },
      { docker: true },
    ),
    rootlessWarning(
      {
        ONECLI_BIND_HOST: "127.0.0.1",
        DOCKER_INFO: "rootless: false",
      },
      { docker: true },
    ),
    rootlessWarning(
      {
        ONECLI_BIND_HOST: "127.0.0.1",
        DOCKER_INFO: "name=rootless",
        SHOW_DOCKER0: "1",
      },
      { docker: true },
    ),
    rootlessWarning(
      {
        ONECLI_BIND_HOST: "127.0.0.1",
        DOCKER_INFO: "seccomp",
        PODMAN_ROOTLESS: "true",
      },
      { docker: true, podman: true },
    ),
  ];
  for (const r of quiet) {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
  }
});

test("install.sh uses podman when docker is absent", () => {
  const r = rootlessWarning(
    { ONECLI_BIND_HOST: "localhost", PODMAN_ROOTLESS: "true" },
    { podman: true },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), ROOTLESS_LOOPBACK_WARNING);
});

test("install.sh folds LOCALHOST and ignores a rootlesskit denial", () => {
  const loud = rootlessWarning(
    { ONECLI_BIND_HOST: "LOCALHOST", DOCKER_INFO: "name=rootless" },
    { docker: true },
  );
  assert.equal(loud.status, 0, loud.stderr);
  assert.equal(loud.stdout.trim(), ROOTLESS_LOOPBACK_WARNING);
  const quiet = rootlessWarning(
    {
      ONECLI_BIND_HOST: "127.0.0.1",
      DOCKER_INFO: "rootless: false (rootlesskit not found)",
    },
    { docker: true },
  );
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout, "");
});

test("the rootless stub does not hardcode host tool paths", () => {
  const src = readFileSync(new URL("./install-sh.test.mjs", import.meta.url), "utf8");
  const start = src.indexOf("const stubRootlessTools");
  const end = src.indexOf("const rootlessWarning");
  const stub = src.slice(start, end);
  assert.ok(stub.includes("command -v"));
  assert.equal(stub.includes("/usr/bin/sh"), false);
  assert.equal(stub.includes("/usr/bin/grep"), false);
});

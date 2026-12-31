import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// The connect script IS the product here, so it is run for real: `sh` and
// `curl` against a local stand-in for the api, in a scratch folder. Nothing
// touches a real home folder or a real profile.

// The CLI's install route, which mounts this one, reaches the database
// through this service. Nothing here calls it.
vi.mock("../services/onboarding-service", () => ({
  markOnboardingCompleteByApiKey: vi.fn(async () => {}),
}));
vi.mock("../providers", () => ({
  getSelfUrl: () => "https://api.test.example",
}));
const served = vi.hoisted(() => ({
  gateway: {
    address: "gateway.test.example:10255",
    scheme: "http" as "http" | "https",
  },
}));
vi.mock("../lib/agent-gateway", () => ({
  agentGateway: () => ({ ...served.gateway }),
}));

const {
  buildConnectScript,
  installConnectRoutes,
  GH_TOKEN_PLACEHOLDER,
  GIT_CONFIG_LINES,
  GIT_REWRITES,
} = await import("./install-connect");
const { installRoutes } = await import("./install");

// Built here: no token-shaped literal sits in the file.
const ID = "abcdefghijkl";
const part = (seed: string) => seed.repeat(43).slice(0, 43);
const TOKEN = `oc_agent_${ID}_${part("Cr7")}`;
const OTHER_TOKEN = `oc_agent_${ID}_${part("Zq4")}`;
const PEM = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

let server: Server;
let origin = "";
const seen: Seen[] = [];
let caAnswer: { status: number; body: string } = { status: 200, body: PEM };

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      if (req.url === "/v1/gateway/ca") {
        res.writeHead(caAnswer.status, { "content-type": "text/plain" });
        res.end(caAnswer.body);
        return;
      }
      // The script asks for the certificate and nothing else.
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the stand-in api has no port");
  }
  origin = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

// ── Stand-in tools ─────────────────────────────────────────────────────────
//
// A few cases give the script a `curl` or a `getent` of their own. Those
// are written ONCE for the file, here, and a case links to them.
//
// Why not one a case: macOS checks an executable file the first time it is
// run, and a file written a moment ago is new every time. Measured on a
// Mac, 150 runs each: the first run of a new two-line `#!/bin/sh` file took
// 423 ms at the median, 1787 ms at the 95th and 3043 ms at most. The same
// file run again took 7 ms, and so does a new symlink to it. A case with a
// new `curl` and a new `getent` paid that twice, and went past the 5 s a
// test has. So the check is paid once, in `beforeAll`, and never in a case.
//
// What differs between cases goes in through the environment:
//   TEST_CURL_ARGS     more arguments for the real curl (`--resolve ...`)
//   TEST_CURL_URL_LOG  a file the urls it was called with are added to
//   TEST_CURL_ENV_LOG  a file its CURL_CA_BUNDLE and SSL_CERT_FILE are added to
const STAND_INS = {
  curl: [
    "#!/bin/sh",
    'if [ -n "${TEST_CURL_ENV_LOG:-}" ]; then',
    `  printf '%s|%s\\n' "\${CURL_CA_BUNDLE:-}" "\${SSL_CERT_FILE:-}" >>"$TEST_CURL_ENV_LOG"`,
    "fi",
    'if [ -n "${TEST_CURL_URL_LOG:-}" ]; then',
    `  for a in "$@"; do case "$a" in http*) printf '%s\\n' "$a" >>"$TEST_CURL_URL_LOG" ;; esac; done`,
    "fi",
    "# Not quoted: it holds several arguments.",
    'exec /usr/bin/curl ${TEST_CURL_ARGS:-} "$@"',
    "",
  ].join("\n"),
  // A container that knows host.docker.internal, and one that does not.
  "getent-knows": '#!/bin/sh\necho "192.168.65.254 host.docker.internal"\n',
  "getent-unknown": "#!/bin/sh\nexit 2\n",
};
type StandIn = keyof typeof STAND_INS;
let standIns = "";

beforeAll(() => {
  standIns = mkdtempSync(join(tmpdir(), "onecli-connect-tools-"));
  for (const [name, text] of Object.entries(STAND_INS)) {
    const file = join(standIns, name);
    writeFileSync(file, text, { mode: 0o755 });
    // The first run, where the system's check of a new file is paid.
    try {
      execFileSync(file, ["--version"], { stdio: "ignore" });
    } catch {
      // `getent-unknown` answers 2 on purpose.
    }
  }
}, 30_000);

afterAll(() => {
  rmSync(standIns, { recursive: true, force: true });
});

const homes: string[] = [];
afterEach(() => {
  served.gateway = { address: "gateway.test.example:10255", scheme: "http" };
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
  seen.length = 0;
  caAnswer = { status: 200, body: PEM };
});

interface Place {
  home: string;
  dir: string;
  envFile: string;
  profile: string;
  script: string;
  /** What this place's stand-in tools are told, through the environment. */
  toolEnv: Record<string, string>;
}

/** Puts a stand-in tool first on this place's PATH, under `as`. */
const standIn = (p: Place, tool: StandIn, as: "curl" | "getent") => {
  const bin = join(p.home, "bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(join(standIns, tool), join(bin, as));
};

const place = (
  opts: {
    scheme?: "http" | "https";
    address?: string;
    /** Where the script looks for system roots; inside the scratch folder. */
    roots?: (home: string) => string[];
  } = {},
): Place => {
  const home = mkdtempSync(join(tmpdir(), "onecli-connect-test-"));
  homes.push(home);
  const script = join(home, "connect.sh");
  writeFileSync(
    script,
    buildConnectScript({
      apiUrl: origin,
      gateway: {
        address: opts.address ?? "default.example.test:10255",
        scheme: opts.scheme ?? "http",
      },
      ...(opts.roots ? { systemRoots: opts.roots(home) } : {}),
      apiSkipsGateway: false,
    }),
  );
  const dir = join(home, "state");
  return {
    home,
    dir,
    envFile: join(dir, "agent.env"),
    profile: join(home, "profile"),
    script,
    toolEnv: {},
  };
};

/**
 * Runs the script as a place that holds `token` does: the token in
 * ONECLI_AGENT_TOKEN, and no arguments. `null`: the variable is not set.
 */
const run = (
  p: Place,
  token: string | null = TOKEN,
  stateDir = p.dir,
  extraEnv: Record<string, string> = {},
  args: string[] = [],
) =>
  new Promise<{ status: number; stdout: string; stderr: string }>((done) => {
    execFile(
      "sh",
      [p.script, ...args],
      {
        // Run inside the scratch folder: a relative path can land only there.
        cwd: p.home,
        env: {
          // Where sh and curl live. Nothing of the caller's own shell leaks in.
          // The scratch folder's own bin comes first, for a test that
          // watches curl.
          PATH: `${p.home}/bin:/usr/bin:/bin`,
          HOME: p.home,
          ONECLI_HOME: stateDir,
          ONECLI_PROFILE: p.profile,
          ...(token === null ? {} : { ONECLI_AGENT_TOKEN: token }),
          ...p.toolEnv,
          ...extraEnv,
        },
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === "number" ? error.code : 0;
        done({ status: error ? code || 1 : 0, stdout, stderr });
      },
    );
  });

/** Every file under a folder, as one text. */
const allText = (folder: string): string =>
  readdirSync(folder, { withFileTypes: true })
    .map((entry) => {
      const path = join(folder, entry.name);
      return entry.isDirectory() ? allText(path) : readFileSync(path, "utf8");
    })
    .join("\n");

/** The calls that were not for the gateway's certificate. There are none. */
const otherCalls = () => seen.filter((r) => r.url !== "/v1/gateway/ca");
const mode = (file: string) => (statSync(file).mode & 0o777).toString(8);

describe("the connect script's text", () => {
  const text = buildConnectScript({
    apiUrl: "https://api.test.example/",
    gateway: { address: "gateway.test.example:10255", scheme: "http" },
    apiSkipsGateway: false,
  });

  it("parses as a POSIX shell script", () => {
    const home = mkdtempSync(join(tmpdir(), "onecli-connect-test-"));
    homes.push(home);
    const file = join(home, "connect.sh");
    writeFileSync(file, text);
    expect(() => execFileSync("sh", ["-n", file])).not.toThrow();
  });

  it("needs sh and curl and nothing else", () => {
    expect(text.startsWith("#!/bin/sh\n")).toBe(true);
    for (const tool of ["jq", "python", "node ", "bash", "wget"]) {
      expect(text, tool).not.toContain(tool);
    }
  });

  it("holds no token, and sends none anywhere", () => {
    expect(text).not.toMatch(/oc_(connect|agent|key)_[a-z2-7]{12}_/);
    // Its one call is for the gateway's certificate, and carries no header.
    expect(text.match(/\bcurl --noproxy/g)).toHaveLength(1);
    expect(text).toContain('"$ONECLI_API_HOST/v1/gateway/ca"');
    expect(text).not.toMatch(/Authorization|OneCLI-Agent|-H |--data|-X POST/);
    // The token is read from the environment, and forgotten once written.
    expect(text).toContain("TOKEN=${ONECLI_AGENT_TOKEN:-}");
    expect(text).toContain('TOKEN=""\n');
  });

  it("knows nothing of what was cut from it", () => {
    for (const gone of [
      "oc_connect_",
      "--name",
      "--replace",
      "--credential",
      "ONECLI_AGENT_CREDENTIAL",
      "ONECLI_AGENT_ID",
      "/v2/",
      "hostname",
    ]) {
      expect(text, gone).not.toContain(gone);
    }
  });

  it("bakes in git and gh settings that are plain inside double and single quotes", () => {
    for (const [key, value] of GIT_REWRITES) {
      expect(key).toMatch(/^[A-Za-z0-9:/._-]+$/);
      expect(value).toMatch(/^[A-Za-z0-9@:/._-]+$/);
    }
    expect(GH_TOKEN_PLACEHOLDER).toMatch(/^[a-z-]+$/);
    expect(text).toContain(
      `  say "export GH_TOKEN='${GH_TOKEN_PLACEHOLDER}'"\n  cat <<'ONECLI_GIT'\n${GIT_CONFIG_LINES.join("\n")}\nONECLI_GIT\n`,
    );
  });

  it("bakes in the api's address, with no trailing slash", () => {
    expect(text).toContain("ONECLI_API_HOST='https://api.test.example'\n");
  });

  it("is never built with a value that could break out of its quotes", () => {
    const gateway = {
      address: "gateway.test.example:10255",
      scheme: "http",
    } as const;
    for (const apiUrl of [
      "https://api.test.example'; touch /tmp/x; '",
      "https://api.test.example/$(id)",
      "javascript:alert(1)",
      "https://api test",
    ]) {
      expect(
        () => buildConnectScript({ apiUrl, gateway, apiSkipsGateway: false }),
        apiUrl,
      ).toThrow();
    }
    for (const address of ["gw'; id; ':1", "gw", "gw:1/x", "$(id):1"]) {
      expect(
        () =>
          buildConnectScript({
            apiUrl: "https://api.test.example",
            gateway: { address, scheme: "http" },
            apiSkipsGateway: false,
          }),
        address,
      ).toThrow();
    }
  });
});

describe("GET /install/connect", () => {
  it("serves the script as plain text, the same for every caller", async () => {
    const res = await installConnectRoutes().request("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    const text = await res.text();
    expect(text).toContain("ONECLI_API_HOST='https://api.test.example'");
    expect(text).toContain("ADDRESS='gateway.test.example:10255'");
    // A query changes nothing: no value of the caller's is ever in the text.
    const other = await installConnectRoutes().request(
      `/?token=${TOKEN}&name=x`,
    );
    expect(await other.text()).toBe(text);
  });

  it("is mounted beside the CLI's install script", async () => {
    const res = await installRoutes().request("/connect");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("ONECLI_API_HOST=");
  });
});

describe("running the connect script", () => {
  it("writes agent.env, mode 0600, for the token in its environment", async () => {
    const p = place();
    const res = await run(p);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(
      `Wrote ${p.envFile} for the agent session's token.`,
    );

    // One call, for the certificate. The token is sent nowhere.
    expect(seen).toHaveLength(1);
    expect(otherCalls()).toHaveLength(0);
    expect(seen[0]?.method).toBe("GET");
    expect(JSON.stringify(seen[0]?.headers)).not.toContain(TOKEN);

    expect(mode(p.envFile)).toBe("600");
    const env = readFileSync(p.envFile, "utf8");
    // The gateway is the one the script was served with.
    const proxy = `http://x:${TOKEN}@default.example.test:10255`;
    for (const name of [
      "HTTPS_PROXY",
      "HTTP_PROXY",
      "https_proxy",
      "http_proxy",
    ]) {
      expect(env).toContain(`export ${name}='${proxy}'\n`);
    }
    const ca = join(p.dir, "gateway-ca.pem");
    const bundle = join(p.dir, "ca-bundle.pem");
    // Node adds to its own roots: the gateway's CA alone.
    expect(env).toContain(`export NODE_EXTRA_CA_CERTS='${ca}'\n`);
    // The rest replace a trust store: the system roots, then the CA.
    for (const name of [
      "SSL_CERT_FILE",
      "CURL_CA_BUNDLE",
      "REQUESTS_CA_BUNDLE",
      "GIT_SSL_CAINFO",
      "PGSSLROOTCERT",
      "AWS_CA_BUNDLE",
      "DENO_CERT",
    ]) {
      expect(env).toContain(`export ${name}='${bundle}'\n`);
    }
    expect(readFileSync(ca, "utf8")).toBe(PEM);
    expect(readFileSync(bundle, "utf8").endsWith(`\n${PEM}`)).toBe(true);
    expect(readFileSync(p.profile, "utf8")).toBe(
      `[ -r '${p.envFile}' ] && . '${p.envFile}'\n`,
    );

    // The token is in agent.env only, and is not printed.
    expect(res.stdout + res.stderr).not.toContain(TOKEN);
    expect(readFileSync(p.profile, "utf8")).not.toContain(TOKEN);
    // Its own line and the four proxy lines, and nowhere else.
    expect(allText(p.home).split(TOKEN).length - 1).toBe(5);

    // A shell can read the file, and gets exactly the proxy URL.
    const read = execFileSync(
      "sh",
      ["-c", `. "${p.envFile}" && printf %s "$HTTPS_PROXY"`],
      { encoding: "utf8" },
    );
    expect(read).toBe(proxy);
  });

  it("agent.env is exactly these lines, and never the old names", async () => {
    const p = place();
    expect((await run(p)).status).toBe(0);
    const proxy = `http://x:${TOKEN}@default.example.test:10255`;
    expect(readFileSync(p.envFile, "utf8").split(p.dir).join("<dir>")).toBe(
      [
        "# Written by the OneCLI connect script. Holds this agent session's token.",
        `export ONECLI_AGENT_TOKEN='${TOKEN}'`,
        `export ONECLI_API_HOST='${origin}'`,
        `export HTTPS_PROXY='${proxy}'`,
        `export HTTP_PROXY='${proxy}'`,
        `export https_proxy='${proxy}'`,
        `export http_proxy='${proxy}'`,
        "export NO_PROXY='localhost,127.0.0.1'",
        "export no_proxy='localhost,127.0.0.1'",
        "export NODE_EXTRA_CA_CERTS='<dir>/gateway-ca.pem'",
        "export NODE_USE_ENV_PROXY='1'",
        "export SSL_CERT_FILE='<dir>/ca-bundle.pem'",
        "export CURL_CA_BUNDLE='<dir>/ca-bundle.pem'",
        "export REQUESTS_CA_BUNDLE='<dir>/ca-bundle.pem'",
        "export GIT_SSL_CAINFO='<dir>/ca-bundle.pem'",
        "export PGSSLROOTCERT='<dir>/ca-bundle.pem'",
        "export AWS_CA_BUNDLE='<dir>/ca-bundle.pem'",
        "export DENO_CERT='<dir>/ca-bundle.pem'",
        "export GH_TOKEN='onecli-gateway-placeholder'",
        "# git: GitHub's SSH addresses become https (git 2.31 and later), after any",
        "# GIT_CONFIG_* settings this shell already has. Added once: a shell started",
        "# from this one already has them.",
        'if [ -z "${ONECLI_GIT_CONFIG_AT-}" ]; then',
        "  case ${GIT_CONFIG_COUNT-} in",
        "    [1-9] | [1-9][0-9] | [1-9][0-9][0-9]) ONECLI_GIT_CONFIG_AT=$GIT_CONFIG_COUNT ;;",
        "    *) ONECLI_GIT_CONFIG_AT=0 ;;",
        "  esac",
        "  export ONECLI_GIT_CONFIG_AT",
        '  export "GIT_CONFIG_KEY_$((ONECLI_GIT_CONFIG_AT + 0))=url.https://github.com/.insteadOf"',
        '  export "GIT_CONFIG_VALUE_$((ONECLI_GIT_CONFIG_AT + 0))=git@github.com:"',
        '  export "GIT_CONFIG_KEY_$((ONECLI_GIT_CONFIG_AT + 1))=url.https://github.com/.insteadOf"',
        '  export "GIT_CONFIG_VALUE_$((ONECLI_GIT_CONFIG_AT + 1))=ssh://git@github.com/"',
        '  export "GIT_CONFIG_KEY_$((ONECLI_GIT_CONFIG_AT + 2))=url.https://gist.github.com/.insteadOf"',
        '  export "GIT_CONFIG_VALUE_$((ONECLI_GIT_CONFIG_AT + 2))=git@gist.github.com:"',
        '  export "GIT_CONFIG_KEY_$((ONECLI_GIT_CONFIG_AT + 3))=url.https://gist.github.com/.insteadOf"',
        '  export "GIT_CONFIG_VALUE_$((ONECLI_GIT_CONFIG_AT + 3))=ssh://git@gist.github.com/"',
        "  export GIT_CONFIG_COUNT=$((ONECLI_GIT_CONFIG_AT + 4))",
        "fi",
        "",
      ].join("\n"),
    );
  });

  it("a shell that reads agent.env sends GitHub's SSH addresses over https, and leaves others alone", async () => {
    const p = place();
    expect((await run(p)).status).toBe(0);
    const resolved = (remote: string) =>
      execFileSync(
        "sh",
        ["-c", `. "${p.envFile}" && git ls-remote --get-url "$0"`, remote],
        // No global or system config of the machine running the test.
        {
          encoding: "utf8",
          env: {
            PATH: "/usr/bin:/bin",
            HOME: p.home,
            GIT_CONFIG_NOSYSTEM: "1",
          },
        },
      ).trim();
    expect(resolved("git@github.com:acme/app.git")).toBe(
      "https://github.com/acme/app.git",
    );
    expect(resolved("ssh://git@github.com/acme/app.git")).toBe(
      "https://github.com/acme/app.git",
    );
    expect(resolved("git@gist.github.com:0123abcd.git")).toBe(
      "https://gist.github.com/0123abcd.git",
    );
    expect(resolved("https://github.com/acme/app.git")).toBe(
      "https://github.com/acme/app.git",
    );
    expect(resolved("git@gitlab.com:acme/app.git")).toBe(
      "git@gitlab.com:acme/app.git",
    );
  });

  it("a shell that already passes git settings keeps them, and reading agent.env again adds nothing", async () => {
    const p = place();
    expect((await run(p)).status).toBe(0);
    // A container's own setting, passed the same way, then the file read
    // twice: once by the shell, once by a shell started from it.
    const seen = execFileSync(
      "sh",
      [
        "-c",
        `. "${p.envFile}" && sh -c '. "$0" && printf "%s\\n" "$GIT_CONFIG_COUNT" && git config --get safe.directory && git ls-remote --get-url git@github.com:acme/app.git' "${p.envFile}"`,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: p.home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "safe.directory",
          GIT_CONFIG_VALUE_0: "/work",
        },
      },
    );
    expect(seen.trim().split("\n")).toEqual([
      "5",
      "/work",
      "https://github.com/acme/app.git",
    ]);
  });

  it("a shell that reads agent.env has the token under its own name", async () => {
    const p = place();
    const res = await run(p);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    // Sourced with the name unset before, so the value is the file's own.
    const read = execFileSync(
      "sh",
      [
        "-c",
        `unset ONECLI_AGENT_TOKEN; . "${p.envFile}" && printf %s "$ONECLI_AGENT_TOKEN"`,
      ],
      { encoding: "utf8" },
    );
    expect(read).toBe(TOKEN);
  });

  it("a second run with another token replaces the file, and adds no second profile line", async () => {
    const p = place();
    expect((await run(p)).status).toBe(0);
    const again = await run(p, OTHER_TOKEN);
    expect(again.stderr).toBe("");
    expect(again.status).toBe(0);
    const env = readFileSync(p.envFile, "utf8");
    expect(env).toContain(OTHER_TOKEN);
    expect(env).not.toContain(TOKEN);
    expect(mode(p.envFile)).toBe("600");
    expect(
      readFileSync(p.profile, "utf8").split("\n").filter(Boolean),
    ).toHaveLength(1);
  });

  it("a profile with no trailing newline keeps its last line", async () => {
    const p = place();
    writeFileSync(p.profile, "export EDITOR=vim");
    expect((await run(p)).status).toBe(0);
    expect(readFileSync(p.profile, "utf8")).toBe(
      `export EDITOR=vim\n[ -r '${p.envFile}' ] && . '${p.envFile}'\n`,
    );
  });

  it("writes the session's id and its vault's id when both are given, and the same file without them", async () => {
    const without = place();
    expect((await run(without)).status).toBe(0);
    const p = place();
    const ids = {
      ONECLI_AGENT_SESSION_ID: "0b9f3c1e-7a52-4d0e-9c11-5a2f6e0d4b77",
      ONECLI_VAULT_ID: "cmf1x2y3z0001abcd_efgh",
    };
    const res = await run(p, TOKEN, p.dir, ids);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    const lines = readFileSync(p.envFile, "utf8").split("\n");
    // The CLI's order: the two ids, then the token.
    expect(lines.slice(1, 4)).toEqual([
      `export ONECLI_AGENT_SESSION_ID='${ids.ONECLI_AGENT_SESSION_ID}'`,
      `export ONECLI_VAULT_ID='${ids.ONECLI_VAULT_ID}'`,
      `export ONECLI_AGENT_TOKEN='${TOKEN}'`,
    ]);
    // Two lines more, and nothing else differs.
    const bare = readFileSync(without.envFile, "utf8")
      .split(without.dir)
      .join(p.dir)
      .split("\n");
    expect(lines.filter((_, i) => i !== 1 && i !== 2)).toEqual(bare);
    // Still one call, for the certificate, and no id in it.
    expect(seen.map((r) => r.url)).toEqual([
      "/v1/gateway/ca",
      "/v1/gateway/ca",
    ]);
    expect(JSON.stringify(seen)).not.toContain(ids.ONECLI_AGENT_SESSION_ID);
    expect(mode(p.envFile)).toBe("600");
    const read = execFileSync(
      "sh",
      [
        "-c",
        `. "${p.envFile}" && printf %s "$ONECLI_AGENT_SESSION_ID $ONECLI_VAULT_ID"`,
      ],
      { encoding: "utf8" },
    );
    expect(read).toBe(`${ids.ONECLI_AGENT_SESSION_ID} ${ids.ONECLI_VAULT_ID}`);
  });

  it("refuses one id without the other, and an id that is not plain, before anything is asked or written", async () => {
    const marker = "pwned-by-an-id";
    const good = "0b9f3c1e-7a52-4d0e-9c11-5a2f6e0d4b77";
    const cases: [Record<string, string>, string][] = [
      [{ ONECLI_AGENT_SESSION_ID: good }, "go together"],
      [{ ONECLI_VAULT_ID: good }, "go together"],
      [
        {
          ONECLI_AGENT_SESSION_ID: `x'; touch ${marker}; '`,
          ONECLI_VAULT_ID: good,
        },
        "ONECLI_AGENT_SESSION_ID does not hold an id.",
      ],
      [
        {
          ONECLI_AGENT_SESSION_ID: good,
          ONECLI_VAULT_ID: `$(touch ${marker})`,
        },
        "ONECLI_VAULT_ID does not hold an id.",
      ],
      [
        { ONECLI_AGENT_SESSION_ID: good, ONECLI_VAULT_ID: "a\nexport X=1" },
        "ONECLI_VAULT_ID does not hold an id.",
      ],
      [
        { ONECLI_AGENT_SESSION_ID: "a".repeat(65), ONECLI_VAULT_ID: good },
        "ONECLI_AGENT_SESSION_ID does not hold an id.",
      ],
    ];
    for (const [ids, words] of cases) {
      const p = place();
      const res = await run(p, TOKEN, p.dir, ids);
      expect(res.status, JSON.stringify(ids)).toBe(1);
      expect(res.stderr, JSON.stringify(ids)).toContain(words);
      expect(res.stderr).not.toContain(marker);
      expect(seen).toHaveLength(0);
      expect(readdirSync(p.home)).toEqual(["connect.sh"]);
      expect(readdirSync(process.cwd())).not.toContain(marker);
    }
  });

  it("refuses a token that is missing or not an agent session's, and prints none back", async () => {
    const marker = "pwned-by-the-token";
    const cases: (string | null)[] = [
      null,
      "",
      "oc_key_nope",
      `oc_connect_${ID}_${part("Tk9")}`,
      "not-a-token",
      `${TOKEN}'; touch ${marker}; '`,
      `${TOKEN} $(touch ${marker})`,
      `oc_agent_x\ny`,
    ];
    for (const token of cases) {
      const p = place();
      const res = await run(p, token);
      expect(res.status, JSON.stringify(token)).toBe(1);
      expect(res.stderr, JSON.stringify(token)).toContain("ONECLI_AGENT_TOKEN");
      // Refused before anything at all was asked of the api or written.
      expect(seen).toHaveLength(0);
      expect(readdirSync(p.home)).toEqual(["connect.sh"]);
      expect(readdirSync(process.cwd())).not.toContain(marker);
      if (token) expect(res.stdout + res.stderr).not.toContain(token);
    }
  });

  it("takes no arguments: not a token, not a flag it once had", async () => {
    const cases: string[][] = [
      [TOKEN],
      [`oc_connect_${ID}_${part("Tk9")}`],
      ["--credential", TOKEN],
      ["--name", "build box"],
      ["--replace"],
      ["--help"],
    ];
    for (const args of cases) {
      const p = place();
      // Even with a good token in the environment.
      const res = await run(p, TOKEN, p.dir, {}, args);
      expect(res.status, JSON.stringify(args)).toBe(1);
      expect(res.stderr).toContain("This script takes no arguments.");
      expect(seen).toHaveLength(0);
      expect(existsSync(p.envFile)).toBe(false);
      for (const arg of args) {
        expect(res.stdout + res.stderr).not.toContain(arg);
      }
    }
  });

  it("with no certificate to fetch, nothing is written", async () => {
    const p = place();
    caAnswer = { status: 503, body: '{"error":"none"}' };
    const res = await run(p);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("Could not fetch the gateway's certificate");
    expect(existsSync(p.envFile)).toBe(false);
    expect(existsSync(p.profile)).toBe(false);

    caAnswer = { status: 200, body: "<html>not a certificate</html>" };
    const other = await run(p);
    expect(other.status).toBe(1);
    expect(other.stderr).toContain("did not look like one");
    expect(existsSync(p.envFile)).toBe(false);
    expect(existsSync(join(p.dir, "gateway-ca.pem"))).toBe(false);
  });

  it("its own call to the api is not held to the gateway's certificate alone", async () => {
    const p = place();
    // A curl that writes down the two settings it was run with, then runs
    // the real one.
    const seenByCurl = join(p.home, "curl-env.log");
    standIn(p, "curl", "curl");
    p.toolEnv = { TEST_CURL_ENV_LOG: seenByCurl };
    // As in a shell that read agent.env: the files written here.
    for (const file of ["gateway-ca.pem", "ca-bundle.pem"]) {
      writeFileSync(seenByCurl, "");
      const trusted = join(p.dir, file);
      const res = await run(p, TOKEN, p.dir, {
        CURL_CA_BUNDLE: trusted,
        SSL_CERT_FILE: trusted,
      });
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      // One call, the certificate: it was not held to them.
      expect(readFileSync(seenByCurl, "utf8")).toBe("|\n");
    }

    // A bundle of the person's own is left as it is.
    const own = join(p.home, "own.pem");
    writeFileSync(own, PEM);
    writeFileSync(seenByCurl, "");
    const again = await run(p, TOKEN, p.dir, {
      CURL_CA_BUNDLE: own,
      SSL_CERT_FILE: own,
    });
    expect(again.status).toBe(0);
    expect(readFileSync(seenByCurl, "utf8")).toBe(`${own}|${own}\n`);
  });

  it("a link planted where a file is first written carries nothing away", async () => {
    const p = place();
    mkdirSync(p.dir);
    const stolen = join(p.home, "stolen");
    const stolenCa = join(p.home, "stolen-ca");
    symlinkSync(stolen, `${p.envFile}.new`);
    symlinkSync(stolenCa, join(p.dir, "gateway-ca.pem.new"));
    const res = await run(p);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    // Nothing was written through either link.
    expect(existsSync(stolen)).toBe(false);
    expect(existsSync(stolenCa)).toBe(false);
    // agent.env is a file of its own, with the token, for its owner only.
    expect(lstatSync(p.envFile).isFile()).toBe(true);
    expect(readFileSync(p.envFile, "utf8")).toContain(TOKEN);
    expect(mode(p.envFile)).toBe("600");
    // Its own line and the four proxy lines, and nowhere else.
    expect(allText(p.home).split(TOKEN).length - 1).toBe(5);
  });

  it("refuses a state folder that is not a plain absolute path", async () => {
    const p = place();
    // Every one of these sits inside the scratch folder.
    for (const dir of [
      "relative/path",
      `${p.home}/a b`,
      `${p.home}/a'b`,
      `${p.home}/$(id)`,
      `${p.home}/a;b`,
    ]) {
      const res = await run(p, TOKEN, dir);
      expect(res.status, dir).toBe(1);
      expect(res.stderr, dir).toContain("The folder for agent.env");
      expect(seen, dir).toHaveLength(0);
      // Only the script itself is in the scratch folder: nothing was made.
      expect(readdirSync(p.home), dir).toEqual(["connect.sh"]);
    }
  });
});

describe("the gateway, as the deployment sets it", () => {
  it("the served script holds the reader's scheme and address: http, then https", async () => {
    const plainText = await (await installConnectRoutes().request("/")).text();
    expect(plainText).toContain("SCHEME='http'\n");

    served.gateway = { address: "gateway.test.example:443", scheme: "https" };
    const tlsText = await (await installConnectRoutes().request("/")).text();
    expect(tlsText).toContain("SCHEME='https'\n");
    expect(tlsText).toContain("ADDRESS='gateway.test.example:443'\n");
  });

  it("looks for system roots in the CLI's places, in its order", () => {
    const text = buildConnectScript({
      apiUrl: "https://api.test.example",
      gateway: { address: "gw.example.test:443", scheme: "https" },
      apiSkipsGateway: false,
    });
    expect(text).toContain(
      "for f in '/etc/ssl/cert.pem' '/etc/ssl/certs/ca-certificates.crt' '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem' '/etc/pki/tls/certs/ca-bundle.crt' '/etc/ssl/ca-bundle.pem'; do\n",
    );
    // Never the caller's SSL_CERT_FILE: in an agent.env shell it is the bundle.
    expect(text).not.toMatch(/cat "\$\{?SSL_CERT_FILE/);
    expect(() =>
      buildConnectScript({
        apiUrl: "https://api.test.example",
        gateway: { address: "gw.example.test:443", scheme: "https" },
        systemRoots: ["/etc/x'; id; '"],
        apiSkipsGateway: false,
      }),
    ).toThrow();
  });

  const ROOTS_PEM =
    "-----BEGIN CERTIFICATE-----\nUk9PVFM=\n-----END CERTIFICATE-----\n";
  // A missing file and one with no certificate in it are both passed over.
  const withRoots = (home: string) => {
    const empty = join(home, "empty.pem");
    writeFileSync(empty, "not a certificate\n");
    const file = join(home, "roots.pem");
    writeFileSync(file, ROOTS_PEM);
    return [join(home, "missing.pem"), empty, file];
  };

  it("over https: the store-replacing settings point at roots plus the gateway's CA", async () => {
    const p = place({
      scheme: "https",
      address: "gw.example.test:443",
      roots: withRoots,
    });
    const res = await run(p);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const env = readFileSync(p.envFile, "utf8");
    const proxy = `https://x:${TOKEN}@gw.example.test:443`;
    for (const name of [
      "HTTPS_PROXY",
      "HTTP_PROXY",
      "https_proxy",
      "http_proxy",
    ]) {
      expect(env).toContain(`export ${name}='${proxy}'\n`);
    }
    const ca = join(p.dir, "gateway-ca.pem");
    const bundle = join(p.dir, "ca-bundle.pem");
    for (const name of [
      "SSL_CERT_FILE",
      "CURL_CA_BUNDLE",
      "REQUESTS_CA_BUNDLE",
      "GIT_SSL_CAINFO",
      "PGSSLROOTCERT",
      "AWS_CA_BUNDLE",
      "DENO_CERT",
    ]) {
      expect(env).toContain(`export ${name}='${bundle}'\n`);
    }
    // Node adds to its own roots: the gateway's CA alone.
    expect(env).toContain(`export NODE_EXTRA_CA_CERTS='${ca}'\n`);
    expect(readFileSync(ca, "utf8")).toBe(PEM);
    expect(readFileSync(bundle, "utf8")).toBe(`${ROOTS_PEM}\n${PEM}`);
    expect(mode(bundle)).toBe("644");
    expect(readFileSync(bundle, "utf8")).not.toContain(TOKEN);
  });

  it("over http too, the bundle is written: the agent may call hosts past the proxy", async () => {
    const p = place({ roots: withRoots });
    const res = await run(p);
    expect(res.status).toBe(0);
    const env = readFileSync(p.envFile, "utf8");
    expect(env).toContain(
      `export HTTPS_PROXY='http://x:${TOKEN}@default.example.test:10255'\n`,
    );
    expect(env).toContain(
      `export SSL_CERT_FILE='${join(p.dir, "ca-bundle.pem")}'\n`,
    );
  });

  it("refuses a folder others can write, before anything is fetched", async () => {
    const p = place({ roots: withRoots });
    mkdirSync(p.dir, { mode: 0o777 });
    chmodSync(p.dir, 0o777);
    const res = await run(p);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("can be written by others");
    expect(seen).toHaveLength(0);
    expect(existsSync(p.envFile)).toBe(false);
  });

  it.each(["https", "http"] as const)(
    "over %s with no system roots: fails loud and writes nothing, never a CA-only bundle",
    async (scheme) => {
      const p = place({
        scheme,
        roots: (home) => [join(home, "none-a.pem"), join(home, "none-b.pem")],
      });
      const res = await run(p);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("No system root certificates were found");
      expect(seen).toHaveLength(0);
      expect(existsSync(p.envFile)).toBe(false);
      expect(existsSync(join(p.dir, "ca-bundle.pem"))).toBe(false);
    },
  );
});

describe("a loopback install, run inside a container", () => {
  /** A container's tools: `getent` that knows host.docker.internal (or
   *  not), and a curl that reaches the stand-in through that name. */
  const container = (p: Place, resolves: boolean) => {
    const port = new URL(origin).port;
    const calledWith = join(p.home, "curl-urls.log");
    standIn(p, resolves ? "getent-knows" : "getent-unknown", "getent");
    standIn(p, "curl", "curl");
    p.toolEnv = {
      TEST_CURL_URL_LOG: calledWith,
      TEST_CURL_ARGS: `--resolve host.docker.internal:${port}:127.0.0.1`,
    };
    return calledWith;
  };
  const proxyOf = (p: Place) =>
    readFileSync(p.envFile, "utf8").match(/^export HTTPS_PROXY='(.*)'$/m)?.[1];
  const inDocker = { ONECLI_RUNTIME: "docker" };

  it("reaches the api and the gateway through host.docker.internal", async () => {
    const p = place({ address: "127.0.0.1:10255" });
    const urls = container(p, true);
    const res = await run(p, TOKEN, p.dir, inDocker);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    const called = readFileSync(urls, "utf8").trim().split("\n");
    expect(called).toHaveLength(1);
    expect(called[0]).toMatch(/^http:\/\/host\.docker\.internal:\d+\//);
    expect(proxyOf(p)).toBe(`http://x:${TOKEN}@host.docker.internal:10255`);
  });

  it("says how to start the container when host.docker.internal is unknown", async () => {
    const p = place({ address: "127.0.0.1:10255" });
    const urls = container(p, false);
    const res = await run(p, TOKEN, p.dir, inDocker);
    expect(res.stdout).toContain(
      "--add-host=host.docker.internal:host-gateway",
    );
    for (const url of readFileSync(urls, "utf8").trim().split("\n"))
      expect(url.startsWith(origin)).toBe(true);
    expect(proxyOf(p)).toBe(`http://x:${TOKEN}@127.0.0.1:10255`);
  });

  it("leaves the host itself, and a non-loopback gateway, as they are", async () => {
    const host = place({ address: "127.0.0.1:10255" });
    container(host, true);
    const onHost = await run(host, TOKEN, host.dir, {
      ONECLI_RUNTIME: "linux",
    });
    expect(onHost.status).toBe(0);
    expect(proxyOf(host)).toBe(`http://x:${TOKEN}@127.0.0.1:10255`);

    const bridge = place({ address: "172.17.0.1:10255" });
    container(bridge, true);
    const inside = await run(bridge, TOKEN, bridge.dir, inDocker);
    expect(inside.status).toBe(0);
    expect(proxyOf(bridge)).toBe(`http://x:${TOKEN}@172.17.0.1:10255`);
  });
});

describe("NO_PROXY names a self-hosted api, and only that", () => {
  const port = () => new URL(origin).port;

  /** A place whose script names the api by `host`, which this machine's
   *  curl reaches at the stand-in; `getent` knows host.docker.internal. */
  const apiAt = (host: string, apiSkipsGateway = false): Place => {
    const p = place();
    writeFileSync(
      p.script,
      buildConnectScript({
        apiUrl: `http://${host}:${port()}`,
        gateway: { address: "default.example.test:10255", scheme: "http" },
        apiSkipsGateway,
      }),
    );
    standIn(p, "getent-knows", "getent");
    standIn(p, "curl", "curl");
    p.toolEnv = {
      TEST_CURL_ARGS: `--resolve ${host}:${port()}:127.0.0.1 --resolve host.docker.internal:${port()}:127.0.0.1`,
    };
    return p;
  };
  const noProxy = (p: Place) => {
    const text = readFileSync(p.envFile, "utf8");
    const upper = text.match(/^export NO_PROXY='(.*)'$/m)?.[1];
    const lower = text.match(/^export no_proxy='(.*)'$/m)?.[1];
    expect(lower).toBe(upper);
    return upper;
  };

  it.each([
    ["10.0.0.5", false],
    ["192.168.1.20", false],
    ["172.17.0.1", false],
    ["100.100.1.1", false],
    ["onecli", false],
    ["10.0.0.5", true],
    ["onecli", true],
  ])(
    "a private or single-label api host (%s) is added (skips gateway: %s)",
    async (host, skips) => {
      const p = apiAt(host, skips);
      const res = await run(p);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      expect(noProxy(p)).toBe(`localhost,127.0.0.1,${host}`);
    },
  );

  it.each(["onecli-live.test", "onecli.corp", "onecli.example.com", "8.8.8.8"])(
    "when the session's api calls skip the gateway, any api host (%s) is added",
    async (host) => {
      const p = apiAt(host, true);
      const res = await run(p);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      expect(noProxy(p)).toBe(`localhost,127.0.0.1,${host}`);
    },
  );

  it.each(["127.0.0.1", "localhost"])(
    "a loopback api (%s) adds nothing: loopback is already there",
    async (host) => {
      const p = apiAt(host);
      const res = await run(p, TOKEN, p.dir, { ONECLI_RUNTIME: "linux" });
      expect(res.status).toBe(0);
      expect(noProxy(p)).toBe("localhost,127.0.0.1");
    },
  );

  it("in a container, a loopback api becomes host.docker.internal, and that is added", async () => {
    const p = apiAt("127.0.0.1");
    const res = await run(p, TOKEN, p.dir, { ONECLI_RUNTIME: "docker" });
    expect(res.status).toBe(0);
    expect(noProxy(p)).toBe("localhost,127.0.0.1,host.docker.internal");
  });

  it("agent.env names the api the script reached, as the container reaches it", async () => {
    const apiHost = (p: Place) =>
      execFileSync(
        "sh",
        [
          "-c",
          `unset ONECLI_API_HOST; . "${p.envFile}" && printf %s "$ONECLI_API_HOST"`,
        ],
        { encoding: "utf8" },
      );
    const onHost = apiAt("10.0.0.5");
    expect((await run(onHost)).status).toBe(0);
    expect(apiHost(onHost)).toBe(`http://10.0.0.5:${port()}`);

    const inContainer = apiAt("127.0.0.1");
    const res = await run(inContainer, TOKEN, inContainer.dir, {
      ONECLI_RUNTIME: "docker",
    });
    expect(res.status).toBe(0);
    expect(apiHost(inContainer)).toBe(`http://host.docker.internal:${port()}`);
  });

  it.each(["api.onecli.sh", "onecli.example.com", "172.32.0.1", "8.8.8.8"])(
    "a public api host (%s) leaves NO_PROXY as it was",
    async (host) => {
      const p = apiAt(host);
      const res = await run(p);
      expect(res.status).toBe(0);
      expect(noProxy(p)).toBe("localhost,127.0.0.1");
    },
  );
});

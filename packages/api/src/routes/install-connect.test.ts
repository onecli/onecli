import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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

const { buildConnectScript, installConnectRoutes } =
  await import("./install-connect");
const { installRoutes } = await import("./install");

// Built here: no token-shaped literal sits in the file.
const ID = "abcdefghijkl";
const part = (seed: string) => seed.repeat(43).slice(0, 43);
const CONNECT_TOKEN = `oc_connect_${ID}_${part("Tk9")}`;
const CREDENTIAL = `oc_agent_${ID}_${part("Cr7")}`;
const OTHER_CREDENTIAL = `oc_agent_${ID}_${part("Zq4")}`;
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
/** What `POST /v2/agents` answers next. */
let answer: { status: number; body: unknown } = { status: 201, body: {} };
let caAnswer: { status: number; body: string } = { status: 200, body: PEM };

const created = (over: Record<string, unknown> = {}) => ({
  id: "agent-1",
  name: "linux-ab12",
  vaultId: "vault-1",
  runtime: "linux",
  createdAt: "2026-01-01T00:00:00.000Z",
  expiresAt: null,
  gateway: { address: "gw.example.test:10255", scheme: "http" },
  credential: CREDENTIAL,
  ...over,
});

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
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body));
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

const homes: string[] = [];
afterEach(() => {
  served.gateway = { address: "gateway.test.example:10255", scheme: "http" };
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
  seen.length = 0;
  answer = { status: 201, body: created() };
  caAnswer = { status: 200, body: PEM };
});

interface Place {
  home: string;
  dir: string;
  envFile: string;
  profile: string;
  script: string;
}

const place = (
  opts: {
    scheme?: "http" | "https";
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
        address: "default.example.test:10255",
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
  };
};

const run = (
  p: Place,
  args: string[],
  stateDir = p.dir,
  extraEnv: Record<string, string> = {},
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

const posts = () => seen.filter((r) => r.method === "POST");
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

  it("holds no token, and never puts one on a command line", () => {
    expect(text).not.toMatch(/oc_(connect|agent|key)_[a-z2-7]{12}_/);
    // The token reaches curl on its standard input.
    expect(text).toContain("curl --noproxy '*' -sS -K -");
    expect(text).not.toMatch(/-H ["']Authorization/);
    // It is forgotten once sent.
    expect(text).toContain("unset TOKEN");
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
    expect(text).toContain("DEFAULT_ADDRESS='gateway.test.example:10255'");
    // A query changes nothing: no value of the caller's is ever in the text.
    const other = await installConnectRoutes().request(
      `/?token=${CONNECT_TOKEN}&name=x`,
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
  it("trades the connect token for an agent and writes agent.env, mode 0600", async () => {
    const p = place();
    answer = { status: 201, body: created() };
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Connected as linux-ab12 to vault vault-1.");

    // One trade, with the token as a bearer and no held credential.
    expect(posts()).toHaveLength(1);
    const post = posts()[0];
    expect(post?.url).toBe("/v2/agents");
    expect(post?.headers.authorization).toBe(`Bearer ${CONNECT_TOKEN}`);
    expect(post?.headers["onecli-agent-credential"]).toBeUndefined();
    const sent: unknown = JSON.parse(post?.body ?? "null");
    expect(sent).toMatchObject({ replace: false });
    expect(sent).not.toHaveProperty("name");
    expect(sent).not.toHaveProperty("vaultId");
    expect(sent).toMatchObject({
      runtime: expect.stringMatching(/^(linux|docker|macos|windows)$/),
    });

    expect(mode(p.envFile)).toBe("600");
    const env = readFileSync(p.envFile, "utf8");
    // The scheme and address are the api's answer, never the script's own.
    const proxy = `http://x:${CREDENTIAL}@gw.example.test:10255`;
    for (const name of [
      "HTTPS_PROXY",
      "HTTP_PROXY",
      "https_proxy",
      "http_proxy",
    ]) {
      expect(env).toContain(`export ${name}='${proxy}'\n`);
    }
    expect(env).toContain("export ONECLI_AGENT_ID='agent-1'\n");
    expect(env).toContain("export ONECLI_VAULT_ID='vault-1'\n");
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
    ]) {
      expect(env).toContain(`export ${name}='${bundle}'\n`);
    }
    expect(readFileSync(ca, "utf8")).toBe(PEM);
    expect(readFileSync(bundle, "utf8").endsWith(`\n${PEM}`)).toBe(true);
    expect(readFileSync(p.profile, "utf8")).toBe(
      `[ -r '${p.envFile}' ] && . '${p.envFile}'\n`,
    );

    // The connect token is on no disk, and in nothing the script printed.
    expect(allText(p.home)).not.toContain(CONNECT_TOKEN);
    expect(allText(p.home)).not.toContain(CONNECT_TOKEN.split("_")[3]);
    expect(res.stdout + res.stderr).not.toContain(CONNECT_TOKEN);
    // The credential is in agent.env only, and is not printed.
    expect(res.stdout + res.stderr).not.toContain(CREDENTIAL);
    expect(readFileSync(p.profile, "utf8")).not.toContain(CREDENTIAL);

    // A shell can read the file, and gets exactly the proxy URL.
    const read = execFileSync(
      "sh",
      ["-c", `. "${p.envFile}" && printf %s "$HTTPS_PROXY"`],
      { encoding: "utf8" },
    );
    expect(read).toBe(proxy);
  });

  it("a shell that reads agent.env has the credential under its own name", async () => {
    const p = place();
    answer = { status: 201, body: created() };
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    // Quoted as the other lines are.
    expect(readFileSync(p.envFile, "utf8")).toContain(
      `export ONECLI_AGENT_CREDENTIAL='${CREDENTIAL}'\n`,
    );
    // Sourced with the name unset before, so the value is the file's own.
    const sourced = (file: string) =>
      execFileSync(
        "sh",
        [
          "-c",
          `unset ONECLI_AGENT_CREDENTIAL; . "${file}" && printf %s "$ONECLI_AGENT_CREDENTIAL"`,
        ],
        { encoding: "utf8" },
      );
    expect(sourced(p.envFile)).toBe(CREDENTIAL);
    expect(mode(p.envFile)).toBe("600");

    // The same with a credential handed in and no trade.
    const handed = place();
    const given = await run(handed, ["--credential", CREDENTIAL]);
    expect(given.stderr).toBe("");
    expect(given.status).toBe(0);
    expect(sourced(handed.envFile)).toBe(CREDENTIAL);
    expect(mode(handed.envFile)).toBe("600");
  });

  it("a second run sends the held credential, and changes nothing when already connected", async () => {
    const p = place();
    expect((await run(p, [CONNECT_TOKEN])).status).toBe(0);
    const before = readFileSync(p.envFile, "utf8");

    // The answer for an agent that is kept carries no credential.
    answer = { status: 200, body: created({ credential: undefined }) };
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(
      "Already connected to vault vault-1 as linux-ab12.",
    );
    expect(posts()).toHaveLength(2);
    expect(posts()[1]?.headers["onecli-agent-credential"]).toBe(CREDENTIAL);
    expect(readFileSync(p.envFile, "utf8")).toBe(before);
    // The profile line is there once.
    expect(
      readFileSync(p.profile, "utf8").split("\n").filter(Boolean),
    ).toHaveLength(1);
    expect(res.stdout + res.stderr).not.toContain(CREDENTIAL);
  });

  it("another vault: says to run again with --replace, exits 1, and changes nothing", async () => {
    const p = place();
    expect((await run(p, [CONNECT_TOKEN])).status).toBe(0);
    const before = readFileSync(p.envFile, "utf8");
    answer = {
      status: 409,
      body: {
        error: {
          code: "conflict",
          message: "This agent is connected to another vault.",
          details: [
            {
              field: "OneCLI-Agent-Credential",
              issue: "agent_on_other_vault",
              message:
                "This agent is connected to Alpha Room. Send replace: true to move it to this vault.",
            },
          ],
          requestId: null,
        },
      },
    };
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(
      "This agent is connected to Alpha Room. Run again with --replace to move it to this vault.",
    );
    expect(readFileSync(p.envFile, "utf8")).toBe(before);
    expect(JSON.parse(posts()[1]?.body ?? "null")).toMatchObject({
      replace: false,
    });

    // With --replace the flag is sent, and the new credential is written.
    answer = {
      status: 201,
      body: created({ id: "agent-2", credential: OTHER_CREDENTIAL }),
    };
    const again = await run(p, [CONNECT_TOKEN, "--replace"]);
    expect(again.status).toBe(0);
    expect(JSON.parse(posts()[2]?.body ?? "null")).toMatchObject({
      replace: true,
    });
    expect(posts()[2]?.headers["onecli-agent-credential"]).toBe(CREDENTIAL);
    const env = readFileSync(p.envFile, "utf8");
    expect(env).toContain(OTHER_CREDENTIAL);
    expect(env).not.toContain(CREDENTIAL);
    expect(mode(p.envFile)).toBe("600");
  });

  it("sends --name, and refuses a name that could break the request", async () => {
    const p = place();
    expect(
      (await run(p, [CONNECT_TOKEN, "--name", "build box 7"])).status,
    ).toBe(0);
    expect(JSON.parse(posts()[0]?.body ?? "null")).toMatchObject({
      name: "build box 7",
    });

    const q = place();
    for (const name of ['a","vaultId":"other', "back\\slash", "line\nbreak"]) {
      const res = await run(q, [CONNECT_TOKEN, "--name", name]);
      expect(res.status, name).toBe(1);
    }
    // Refused before anything was asked of the api or written.
    expect(seen.filter((r) => r.headers.authorization)).toHaveLength(1);
    expect(existsSync(q.envFile)).toBe(false);
  });

  it("a refused token writes nothing", async () => {
    const p = place();
    answer = {
      status: 401,
      body: {
        error: {
          code: "unauthenticated",
          message: "Invalid API key or token.",
          details: [],
          requestId: null,
        },
      },
    };
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("The connect token was not accepted.");
    expect(existsSync(p.envFile)).toBe(false);
    expect(existsSync(p.profile)).toBe(false);
    expect(allText(p.home)).not.toContain(CONNECT_TOKEN);
    expect(res.stdout + res.stderr).not.toContain(CONNECT_TOKEN);
  });

  it("an answer that is not safe to put in a file a shell reads is refused, and nothing is written", async () => {
    const marker = "pwned-by-the-answer";
    const hostile: Record<string, unknown>[] = [
      { credential: `oc_agent_x'; touch ${marker}; '` },
      { credential: "not-a-credential" },
      { credential: "" },
      { gateway: { address: `gw:1'; touch ${marker}; '`, scheme: "http" } },
      { gateway: { address: "gw.example.test:10255", scheme: "file" } },
      { gateway: { address: "", scheme: "http" } },
      { id: `a'; touch ${marker}; '` },
      { vaultId: "$(touch pwned)" },
    ];
    for (const over of hostile) {
      const p = place();
      answer = { status: 201, body: created(over) };
      const res = await run(p, [CONNECT_TOKEN]);
      expect(res.status, JSON.stringify(over)).toBe(1);
      expect(res.stderr).toContain("Nothing was written.");
      expect(existsSync(p.envFile), JSON.stringify(over)).toBe(false);
      expect(existsSync(p.profile)).toBe(false);
      expect(readdirSync(p.home)).not.toContain(marker);
      expect(readdirSync(process.cwd())).not.toContain(marker);
    }
  });

  it("with no certificate to fetch, no agent is made", async () => {
    const p = place();
    caAnswer = { status: 503, body: '{"error":"none"}' };
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("Could not fetch the gateway's certificate");
    expect(posts()).toHaveLength(0);
    expect(existsSync(p.envFile)).toBe(false);

    caAnswer = { status: 200, body: "<html>not a certificate</html>" };
    const other = await run(p, [CONNECT_TOKEN]);
    expect(other.status).toBe(1);
    expect(other.stderr).toContain("did not look like one");
    expect(posts()).toHaveLength(0);
    expect(existsSync(join(p.dir, "gateway-ca.pem"))).toBe(false);
  });

  it("--credential writes agent.env with no trade", async () => {
    const p = place();
    const res = await run(p, ["--credential", CREDENTIAL]);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(posts()).toHaveLength(0);
    expect(mode(p.envFile)).toBe("600");
    const env = readFileSync(p.envFile, "utf8");
    // No trade, so the address is the one the script was served with.
    expect(env).toContain(
      `export HTTPS_PROXY='http://x:${CREDENTIAL}@default.example.test:10255'\n`,
    );
    expect(env).not.toContain("ONECLI_AGENT_ID");
    expect(res.stdout + res.stderr).not.toContain(CREDENTIAL);
  });

  it("refuses what it was not given properly, and prints no argument back", async () => {
    const cases: string[][] = [
      [],
      ["--credential", "oc_key_nope"],
      ["--credential", `${CREDENTIAL}'; id; '`],
      [CONNECT_TOKEN, "--credential", CREDENTIAL],
      [CONNECT_TOKEN, CONNECT_TOKEN],
      [`${CONNECT_TOKEN}'; id; '`],
      ["oc_connet_typo_of_a_token"],
      ["--name"],
    ];
    for (const args of cases) {
      const p = place();
      const res = await run(p, args);
      expect(res.status, JSON.stringify(args)).toBe(1);
      // Refused before anything at all was asked of the api.
      expect(seen).toHaveLength(0);
      expect(existsSync(p.envFile)).toBe(false);
      for (const arg of args.filter((a) => a.startsWith("oc_"))) {
        expect(res.stdout + res.stderr).not.toContain(arg);
      }
    }
  });

  it("its own calls to the api are not held to the gateway's certificate alone", async () => {
    const p = place();
    // A curl that writes down the two settings it was run with, then runs
    // the real one.
    const seenByCurl = join(p.home, "curl-env.log");
    mkdirSync(join(p.home, "bin"));
    writeFileSync(
      join(p.home, "bin", "curl"),
      [
        "#!/bin/sh",
        `printf '%s|%s\\n' "\${CURL_CA_BUNDLE:-}" "\${SSL_CERT_FILE:-}" >>'${seenByCurl}'`,
        'exec /usr/bin/curl "$@"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    // As in a shell that read agent.env: only the gateway's certificate.
    const ca = join(p.dir, "gateway-ca.pem");
    const res = await run(p, [CONNECT_TOKEN], p.dir, {
      CURL_CA_BUNDLE: ca,
      SSL_CERT_FILE: ca,
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    // Two calls, the certificate and the trade: neither was held to it.
    expect(readFileSync(seenByCurl, "utf8")).toBe("|\n|\n");

    // A bundle of the person's own is left as it is.
    const own = join(p.home, "own.pem");
    writeFileSync(own, PEM);
    writeFileSync(seenByCurl, "");
    const again = await run(p, [CONNECT_TOKEN], p.dir, {
      CURL_CA_BUNDLE: own,
      SSL_CERT_FILE: own,
    });
    expect(again.status).toBe(0);
    expect(readFileSync(seenByCurl, "utf8")).toBe(
      `${own}|${own}\n${own}|${own}\n`,
    );
  });

  it("a link planted where a file is first written carries nothing away", async () => {
    const p = place();
    mkdirSync(p.dir);
    const stolen = join(p.home, "stolen");
    const stolenCa = join(p.home, "stolen-ca");
    symlinkSync(stolen, `${p.envFile}.new`);
    symlinkSync(stolenCa, join(p.dir, "gateway-ca.pem.new"));
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    // Nothing was written through either link.
    expect(existsSync(stolen)).toBe(false);
    expect(existsSync(stolenCa)).toBe(false);
    // agent.env is a file of its own, with the credential, for its owner only.
    expect(lstatSync(p.envFile).isFile()).toBe(true);
    expect(readFileSync(p.envFile, "utf8")).toContain(CREDENTIAL);
    expect(mode(p.envFile)).toBe("600");
    // Its own line and the four proxy lines, and nowhere else.
    expect(allText(p.home).split(CREDENTIAL).length - 1).toBe(5);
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
      const res = await run(p, [CONNECT_TOKEN], dir);
      expect(res.status, dir).toBe(1);
      expect(res.stderr, dir).toContain("The folder for agent.env");
      expect(posts(), dir).toHaveLength(0);
      // Only the script itself is in the scratch folder: nothing was made.
      expect(readdirSync(p.home), dir).toEqual(["connect.sh"]);
    }
  });
});

describe("the gateway's scheme, as the deployment sets it", () => {
  it("the served script's DEFAULT_SCHEME is the reader's: http, then https", async () => {
    const plainText = await (await installConnectRoutes().request("/")).text();
    expect(plainText).toContain("DEFAULT_SCHEME='http'\n");

    served.gateway = { address: "gateway.test.example:443", scheme: "https" };
    const tlsText = await (await installConnectRoutes().request("/")).text();
    expect(tlsText).toContain("DEFAULT_SCHEME='https'\n");
    expect(tlsText).toContain("DEFAULT_ADDRESS='gateway.test.example:443'\n");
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
    const p = place({ scheme: "https", roots: withRoots });
    answer = {
      status: 201,
      body: created({
        gateway: { address: "gw.example.test:443", scheme: "https" },
      }),
    };
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    const env = readFileSync(p.envFile, "utf8");
    const proxy = `https://x:${CREDENTIAL}@gw.example.test:443`;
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
    ]) {
      expect(env).toContain(`export ${name}='${bundle}'\n`);
    }
    expect(env).toContain(`export PGSSLROOTCERT='${bundle}'\n`);
    // Node adds to its own roots: the gateway's CA alone.
    expect(env).toContain(`export NODE_EXTRA_CA_CERTS='${ca}'\n`);
    expect(readFileSync(ca, "utf8")).toBe(PEM);
    expect(readFileSync(bundle, "utf8")).toBe(`${ROOTS_PEM}\n${PEM}`);
    expect(mode(bundle)).toBe("644");
    expect(readFileSync(bundle, "utf8")).not.toContain(CREDENTIAL);
  });

  it("over http too, the bundle is written: the agent may call hosts past the proxy", async () => {
    const p = place({ roots: withRoots });
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.status).toBe(0);
    const env = readFileSync(p.envFile, "utf8");
    expect(env).toContain(
      `export HTTPS_PROXY='http://x:${CREDENTIAL}@gw.example.test:10255'\n`,
    );
    expect(env).toContain(
      `export SSL_CERT_FILE='${join(p.dir, "ca-bundle.pem")}'\n`,
    );
  });

  it("refuses a folder others can write, before the trade", async () => {
    const p = place({ roots: withRoots });
    mkdirSync(p.dir, { mode: 0o777 });
    chmodSync(p.dir, 0o777);
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("can be written by others");
    expect(posts()).toHaveLength(0);
    expect(existsSync(p.envFile)).toBe(false);
  });

  it("over https with no system roots: fails loud and writes no agent.env", async () => {
    const p = place({
      scheme: "https",
      roots: (home) => [join(home, "none-a.pem"), join(home, "none-b.pem")],
    });
    answer = {
      status: 201,
      body: created({
        gateway: { address: "gw.example.test:443", scheme: "https" },
      }),
    };
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("No system root certificates were found");
    // Said before the trade: no agent was asked for.
    expect(posts()).toHaveLength(0);
    expect(seen).toHaveLength(0);
    expect(existsSync(p.envFile)).toBe(false);
    expect(existsSync(join(p.dir, "ca-bundle.pem"))).toBe(false);
  });

  it("with no system roots on an http deployment: the same, never a CA-only bundle", async () => {
    const p = place({
      scheme: "http",
      roots: (home) => [join(home, "none.pem")],
    });
    answer = {
      status: 201,
      body: created({
        gateway: { address: "gw.example.test:443", scheme: "https" },
      }),
    };
    const res = await run(p, [CONNECT_TOKEN]);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("No system root certificates were found");
    expect(seen).toHaveLength(0);
    expect(existsSync(p.envFile)).toBe(false);
  });
});

describe("a loopback install, run inside a container", () => {
  /** A container's tools: `getent` that knows host.docker.internal (or
   *  not), and a curl that reaches the stand-in through that name. */
  const container = (p: Place, resolves: boolean) => {
    const port = new URL(origin).port;
    const calledWith = join(p.home, "curl-urls.log");
    mkdirSync(join(p.home, "bin"));
    writeFileSync(
      join(p.home, "bin", "getent"),
      `#!/bin/sh\n${resolves ? 'echo "192.168.65.254 host.docker.internal"' : "exit 2"}\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(p.home, "bin", "curl"),
      [
        "#!/bin/sh",
        `for a in "$@"; do case "$a" in http*) printf '%s\\n' "$a" >>'${calledWith}' ;; esac; done`,
        `exec /usr/bin/curl --resolve host.docker.internal:${port}:127.0.0.1 "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return calledWith;
  };
  const proxyOf = (p: Place) =>
    readFileSync(p.envFile, "utf8").match(/^export HTTPS_PROXY='(.*)'$/m)?.[1];

  it("reaches the api and the gateway through host.docker.internal", async () => {
    const p = place();
    const urls = container(p, true);
    answer = {
      status: 201,
      body: created({
        gateway: { address: "127.0.0.1:10255", scheme: "http" },
      }),
    };
    const res = await run(p, [CONNECT_TOKEN], p.dir, {
      ONECLI_RUNTIME: "docker",
    });
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    const called = readFileSync(urls, "utf8").trim().split("\n");
    expect(called).toHaveLength(2);
    for (const url of called)
      expect(url).toMatch(/^http:\/\/host\.docker\.internal:\d+\//);
    expect(proxyOf(p)).toBe(
      `http://x:${CREDENTIAL}@host.docker.internal:10255`,
    );
  });

  it("says how to start the container when host.docker.internal is unknown", async () => {
    const p = place();
    const urls = container(p, false);
    answer = {
      status: 201,
      body: created({
        gateway: { address: "127.0.0.1:10255", scheme: "http" },
      }),
    };
    const res = await run(p, [CONNECT_TOKEN], p.dir, {
      ONECLI_RUNTIME: "docker",
    });
    expect(res.stdout).toContain(
      "--add-host=host.docker.internal:host-gateway",
    );
    for (const url of readFileSync(urls, "utf8").trim().split("\n"))
      expect(url.startsWith(origin)).toBe(true);
    expect(proxyOf(p)).toBe(`http://x:${CREDENTIAL}@127.0.0.1:10255`);
  });

  it("leaves the host itself, and a non-loopback gateway, as they are", async () => {
    const host = place();
    container(host, true);
    answer = {
      status: 201,
      body: created({
        gateway: { address: "127.0.0.1:10255", scheme: "http" },
      }),
    };
    const onHost = await run(host, [CONNECT_TOKEN], host.dir, {
      ONECLI_RUNTIME: "linux",
    });
    expect(onHost.status).toBe(0);
    expect(proxyOf(host)).toBe(`http://x:${CREDENTIAL}@127.0.0.1:10255`);

    const bridge = place();
    container(bridge, true);
    answer = {
      status: 201,
      body: created({
        gateway: { address: "172.17.0.1:10255", scheme: "http" },
      }),
    };
    const inDocker = await run(bridge, [CONNECT_TOKEN], bridge.dir, {
      ONECLI_RUNTIME: "docker",
    });
    expect(inDocker.status).toBe(0);
    expect(proxyOf(bridge)).toBe(`http://x:${CREDENTIAL}@172.17.0.1:10255`);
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
    mkdirSync(join(p.home, "bin"));
    writeFileSync(
      join(p.home, "bin", "getent"),
      '#!/bin/sh\necho "192.168.65.254 host.docker.internal"\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(p.home, "bin", "curl"),
      [
        "#!/bin/sh",
        `exec /usr/bin/curl --resolve ${host}:${port()}:127.0.0.1 --resolve host.docker.internal:${port()}:127.0.0.1 "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return p;
  };
  const noProxy = (p: Place) => {
    const text = readFileSync(p.envFile, "utf8");
    const upper = text.match(/^export NO_PROXY='(.*)'$/m)?.[1];
    const lower = text.match(/^export no_proxy='(.*)'$/m)?.[1];
    expect(lower).toBe(upper);
    return upper;
  };
  /** agent.env with this run's own folder put back as a fixed word. */
  const envText = (p: Place) =>
    readFileSync(p.envFile, "utf8").split(p.dir).join("<dir>");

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
      const res = await run(p, [CONNECT_TOKEN]);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      expect(noProxy(p)).toBe(`localhost,127.0.0.1,${host}`);
    },
  );

  it.each(["onecli-live.test", "onecli.corp", "onecli.example.com", "8.8.8.8"])(
    "when the agent's api calls skip the gateway, any api host (%s) is added",
    async (host) => {
      const p = apiAt(host, true);
      const res = await run(p, [CONNECT_TOKEN]);
      expect(res.stderr).toBe("");
      expect(res.status).toBe(0);
      expect(noProxy(p)).toBe(`localhost,127.0.0.1,${host}`);
    },
  );

  it("the hosted script is the same text as before, byte for byte", () => {
    const text = buildConnectScript({
      apiUrl: "https://api.onecli.sh",
      gateway: { address: "gateway.onecli.sh:443", scheme: "https" },
      apiSkipsGateway: false,
    });
    expect(createHash("sha256").update(text).digest("hex")).toBe(
      "5e0c05d083c974ce471256d6e75ddb98ac5480f68631d3e89efa68ddb090346a",
    );
  });

  it.each(["127.0.0.1", "localhost"])(
    "a loopback api (%s) adds nothing: loopback is already there",
    async (host) => {
      const p = apiAt(host);
      const res = await run(p, [CONNECT_TOKEN], p.dir, {
        ONECLI_RUNTIME: "linux",
      });
      expect(res.status).toBe(0);
      expect(noProxy(p)).toBe("localhost,127.0.0.1");
    },
  );

  it("in a container, a loopback api becomes host.docker.internal, and that is added", async () => {
    const p = apiAt("127.0.0.1");
    const res = await run(p, [CONNECT_TOKEN], p.dir, {
      ONECLI_RUNTIME: "docker",
    });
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
    expect((await run(onHost, [CONNECT_TOKEN])).status).toBe(0);
    expect(apiHost(onHost)).toBe(`http://10.0.0.5:${port()}`);

    const inContainer = apiAt("127.0.0.1");
    const res = await run(inContainer, [CONNECT_TOKEN], inContainer.dir, {
      ONECLI_RUNTIME: "docker",
    });
    expect(res.status).toBe(0);
    expect(apiHost(inContainer)).toBe(`http://host.docker.internal:${port()}`);
  });

  it.each(["api.onecli.sh", "onecli.example.com", "172.32.0.1", "8.8.8.8"])(
    "a public api host (%s) leaves NO_PROXY as it was",
    async (host) => {
      const p = apiAt(host);
      const res = await run(p, [CONNECT_TOKEN]);
      expect(res.status).toBe(0);
      expect(noProxy(p)).toBe("localhost,127.0.0.1");
      const bundle = `<dir>/${readFileSync(p.envFile, "utf8").match(/SSL_CERT_FILE='[^']*\/([^/']+)'/)?.[1] ?? ""}`;
      const ca = `<dir>/${readFileSync(p.envFile, "utf8").match(/NODE_EXTRA_CA_CERTS='[^']*\/([^/']+)'/)?.[1] ?? ""}`;
      const proxy = `http://x:${CREDENTIAL}@gw.example.test:10255`;
      expect(envText(p)).toBe(
        [
          "# Written by the OneCLI connect script. Holds this agent's credential.",
          "export ONECLI_AGENT_ID='agent-1'",
          "export ONECLI_VAULT_ID='vault-1'",
          `export ONECLI_AGENT_CREDENTIAL='${CREDENTIAL}'`,
          `export ONECLI_API_HOST='http://${host}:${port()}'`,
          `export HTTPS_PROXY='${proxy}'`,
          `export HTTP_PROXY='${proxy}'`,
          `export https_proxy='${proxy}'`,
          `export http_proxy='${proxy}'`,
          "export NO_PROXY='localhost,127.0.0.1'",
          "export no_proxy='localhost,127.0.0.1'",
          `export NODE_EXTRA_CA_CERTS='${ca}'`,
          "export NODE_USE_ENV_PROXY='1'",
          `export SSL_CERT_FILE='${bundle}'`,
          `export CURL_CA_BUNDLE='${bundle}'`,
          `export REQUESTS_CA_BUNDLE='${bundle}'`,
          `export GIT_SSL_CAINFO='${bundle}'`,
          `export PGSSLROOTCERT='${bundle}'`,
          "",
        ].join("\n"),
      );
    },
  );
});

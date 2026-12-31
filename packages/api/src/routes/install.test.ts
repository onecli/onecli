import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// The install-script endpoint's param contract and script shape: `tool=`,
// and that `agent=` is not read. The script itself is asserted as text: it IS the product here.

const onboardingService = vi.hoisted(() => ({
  markOnboardingCompleteByApiKey: vi.fn(async () => {}),
}));

vi.mock("../services/onboarding-service", () => ({
  markOnboardingCompleteByApiKey:
    onboardingService.markOnboardingCompleteByApiKey,
}));

vi.mock("../providers", () => ({
  getSelfUrl: () => "https://api.test.example",
}));

const { installRoutes } = await import("./install");
const { ONECLI_COMMANDS, onecliCommandsIn } =
  await import("../testing/onecli-commands");
const {
  prepareServedScriptStandIns,
  removeServedScriptStandIns,
  runServedScript,
} = await import("../testing/run-served-script");

// The stand-in tools are written and first run here, once for the file: a
// new executable's first run is slow on macOS (see run-served-script.ts).
beforeAll(prepareServedScriptStandIns, 30_000);
afterAll(removeServedScriptStandIns);

const app = installRoutes();
const KEY = `oc_${"a".repeat(64)}`;

const fetchScript = async (query: string) => {
  const res = await app.request(`/cli?${query}`);
  expect(res.status).toBe(200);
  return res.text();
};

beforeEach(() => {
  onboardingService.markOnboardingCompleteByApiKey.mockClear();
});

describe("GET /cli — param contract", () => {
  // The snippet's api-host variable is ONECLI_API_HOST — the old ONECLI_URL
  // name collided with the dashboard-URL meaning elsewhere and is banned for
  // new surfaces (routes/migrate-nanoclaw.ts keeps it, frozen field format).
  it("names the api host ONECLI_API_HOST, never ONECLI_URL", async () => {
    const script = await fetchScript(`key=${KEY}`);
    expect(script).toContain('ONECLI_API_HOST="https://api.test.example"');
    expect(script).toContain('onecli config set api-host "$ONECLI_API_HOST"');
    expect(script).not.toMatch(/\bONECLI_URL\b/);
  });

  it("rejects a malformed key", async () => {
    const res = await app.request("/cli?key=oc_short");
    expect(res.status).toBe(400);
  });

  it("rejects an unknown tool", async () => {
    const res = await app.request(`/cli?key=${KEY}&tool=vim`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid tool identifier" });
  });

  it("marks onboarding complete when a key is present", async () => {
    await fetchScript(`key=${KEY}`);
    expect(
      onboardingService.markOnboardingCompleteByApiKey,
    ).toHaveBeenCalledWith(KEY);
  });

  it("keyless request emits the device-auth flow and skips the marker", async () => {
    const script = await fetchScript("tool=claude-code");
    expect(script).toContain("/v1/auth/cli/session");
    expect(
      onboardingService.markOnboardingCompleteByApiKey,
    ).not.toHaveBeenCalled();
  });
});

describe("GET /cli: agent= is not read", () => {
  it("is not a tool, pins nothing and is never refused", async () => {
    for (const query of [
      `key=${KEY}&agent=claude-code`,
      `key=${KEY}&tool=cursor&agent=claude-code`,
      `key=${KEY}&agent=writer-bot`,
      `key=${KEY}&tool=codex&agent=Bad_Name`,
    ]) {
      const script = await fetchScript(query);
      expect(script, query).not.toContain("AGENT=");
      expect(script, query).not.toContain("config set agent");
      expect(script, query).not.toContain("--agent");
      expect(script, query).not.toContain("alias claude");
    }
    expect(await fetchScript(`key=${KEY}&agent=claude-code`)).toBe(
      await fetchScript(`key=${KEY}`),
    );
  });
});

describe("GET /cli — script shape", () => {
  it("supports every CLI-table tool", async () => {
    for (const [tool, alias] of [
      ["claude-code", "claude"],
      ["cursor", "cursor"],
      ["codex", "codex"],
      ["hermes", "hermes"],
      ["jcode", "jcode"],
      ["opencode", "opencode"],
      ["openclaw", "openclaw"],
    ]) {
      const script = await fetchScript(`key=${KEY}&tool=${tool}`);
      expect(script, tool).toContain(`alias ${alias}`);
    }
  });

  it("aliases a multi-word run command to its one-word shortcut", async () => {
    const script = await fetchScript(`key=${KEY}&tool=openclaw`);
    expect(script).toContain(
      'alias openclaw=\\"onecli run -- openclaw gateway run\\"',
    );
    expect(script).toContain("After that, just run: openclaw");
  });

  it("the shortcut command keeps the last line of a file with no trailing newline", async () => {
    const { output } = runServedScript(
      await fetchScript(`key=${KEY}&tool=openclaw`),
    );
    const command = output.split("\n").find((line) => line.includes(">> ~/"));
    expect(command).toBeDefined();
    const home = mkdtempSync(join(tmpdir(), "onecli-alias-"));
    try {
      const rc = join(home, command!.split(">> ~/")[1]!.trim());
      writeFileSync(rc, "export EDITOR=vim");
      execFileSync("sh", ["-c", command!], {
        env: { ...process.env, HOME: home },
      });
      expect(readFileSync(rc, "utf8")).toBe(
        'export EDITOR=vim\nalias openclaw="onecli run -- openclaw gateway run"\n',
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps accepting legacy github-copilot without offering it anywhere new", async () => {
    // Old dialog URLs and the onboarding survey still send it — a copied
    // command must never start failing.
    const asTool = await fetchScript(`key=${KEY}&tool=github-copilot`);
    expect(asTool).toContain("alias copilot");
  });

  it("keeps the install-complete notification", async () => {
    const script = await fetchScript(`key=${KEY}&tool=claude-code`);
    expect(script).toContain("/v1/onboarding/install-complete");
  });

  it("every variant is syntactically valid shell (sh -n)", async () => {
    const { spawnSync } = await import("node:child_process");
    const variants = [
      `key=${KEY}&tool=claude-code&agent=writer-bot`,
      `key=${KEY}&agent=claude-code`,
      `key=${KEY}`,
      "tool=opencode",
      // The multi-word alias template nests quotes — the likeliest place for
      // the generated shell to go syntactically wrong.
      `key=${KEY}&tool=openclaw&agent=openclaw-bot`,
    ];
    for (const query of variants) {
      const script = await fetchScript(query);
      const check = spawnSync("sh", ["-n"], { input: script });
      expect(check.status, `sh -n failed for ?${query}: ${check.stderr}`).toBe(
        0,
      );
    }
  });
});

// The script installs the LATEST CLI and then drives it. A command the CLI
// does not have fails at a person's terminal with its output thrown away,
// so the script is held against the CLI's own command list, and then run.
describe("GET /cli: the script drives the CLI that is installed", () => {
  it("names only commands the CLI has", async () => {
    for (const query of [
      `key=${KEY}`,
      "tool=opencode",
      `key=${KEY}&tool=openclaw`,
    ]) {
      const named = onecliCommandsIn(await fetchScript(query));
      expect(named.filter((word) => !ONECLI_COMMANDS.includes(word))).toEqual(
        [],
      );
      expect(named).toContain("login");
      expect(named).toContain("config");
    }
  });

  it("gives the key on stdin, never as an argument", async () => {
    const script = await fetchScript(`key=${KEY}`);
    expect(script).toContain(
      `printf '%s' "$ONECLI_API_KEY" | onecli login --api-key - >/dev/null 2>&1`,
    );
    expect(script).not.toMatch(/--api-key\s+"?\$/);
  });

  it("signs the CLI in and only then says it is ready", async () => {
    const run = runServedScript(await fetchScript(`key=${KEY}`));
    expect(run.output).toContain("OneCLI CLI is ready!");
    expect(run.code).toBe(0);
    expect(run.cli).toEqual([
      "onecli config set api-host https://api.test.example",
      "onecli login --api-key -",
      `stdin ${KEY}`,
    ]);
  });

  it("says so and ends with 1 when the sign-in fails", async () => {
    const run = runServedScript(await fetchScript(`key=${KEY}`), {
      refuseLogin: true,
    });
    expect(run.output).toContain("it could not sign in with this key");
    expect(run.output).toContain("onecli login");
    expect(run.output).not.toContain("is ready");
    expect(run.code).toBe(1);
  });

  it("says so and ends with 1 when the CLI was not installed", async () => {
    const run = runServedScript(await fetchScript(`key=${KEY}`), {
      cliInstalled: false,
    });
    expect(run.output).toContain("The OneCLI CLI was not installed.");
    expect(run.output).not.toContain("is ready");
    expect(run.code).toBe(1);
    expect(run.cli).toEqual([]);
  });
});

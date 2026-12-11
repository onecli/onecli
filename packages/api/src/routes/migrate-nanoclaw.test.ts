import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The NanoClaw migration script's .env format is a FROZEN field contract:
// deployed NanoClaw installs carry `ONECLI_URL=` / `ONECLI_API_KEY=` lines
// this script wrote, and re-running it must keep grep-v-ing and re-appending
// those exact keys forever. The ONECLI_URL *name* is banned for new surfaces
// (it collided with the dashboard-URL meaning); this route is the sole
// deliberate survivor. These pins exist so a rename sweep cannot touch it.

vi.mock("../providers", () => ({
  getSelfUrl: () => "https://api.test.example",
}));

// A script with a pinned key reads the key's owner and marks onboarding:
// both are the database's, and neither is what these tests are about.
vi.mock("../services/old-key-owner", () => ({
  findOldKeyOwner: async () => ({ workspaceId: "vaultabcdefghijk" }),
}));
vi.mock("../services/onboarding-service", () => ({
  markOnboardingCompleteByApiKey: async () => {},
}));

const { migrateNanoclawRoutes, SECRET_EXTRACTOR_JS } =
  await import("./migrate-nanoclaw");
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

// A folder for one case's file, removed when this file is done.
const scratchFolders: string[] = [];
const scratchFolder = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchFolders.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratchFolders.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const app = migrateNanoclawRoutes();
const run = promisify(execFile);

const fetchScript = async () => {
  // No `key=`: the keyless path builds the same frozen script (device-auth
  // block instead of a pinned key) without touching the database.
  const res = await app.request("/nanoclaw?url=https://api.test.example");
  expect(res.status).toBe(200);
  return res.text();
};

describe("migrate-nanoclaw — frozen .env contract", () => {
  it("keeps the ONECLI_URL script var and DASHBOARD_URL beside it", async () => {
    const script = await fetchScript();
    expect(script).toContain('ONECLI_URL="https://api.test.example"');
    expect(script).toContain('DASHBOARD_URL="http://localhost:10254"');
  });

  it("keeps the exact grep-v strip of both frozen keys", async () => {
    const script = await fetchScript();
    expect(script).toContain(
      'grep -v "^ONECLI_URL=" "$ENV_FILE" | grep -v "^ONECLI_API_KEY=" > "$ENV_FILE.tmp"',
    );
  });

  it("keeps the exact re-append of both frozen keys", async () => {
    const script = await fetchScript();
    expect(script).toContain('echo "ONECLI_URL=$ONECLI_URL" >> "$ENV_FILE"');
    expect(script).toContain(
      'echo "ONECLI_API_KEY=$ONECLI_API_KEY" >> "$ENV_FILE"',
    );
  });

  it("keeps the manual-fallback instructions naming the frozen keys", async () => {
    const script = await fetchScript();
    expect(script).toContain('echo "    ONECLI_URL=$ONECLI_URL"');
    expect(script).toContain('echo "    ONECLI_API_KEY=$ONECLI_API_KEY"');
  });

  it("is valid shell (sh -n)", async () => {
    const script = await fetchScript();
    const dir = scratchFolder("onecli-nanoclaw-");
    const file = join(dir, "migrate.sh");
    writeFileSync(file, script);
    await expect(run("sh", ["-n", file])).resolves.toBeTruthy();
  });

  it("ends with the vault's short link and today's words, and no page that is gone", async () => {
    const script = await fetchScript();
    // `/v/<vaultId>` is the dashboard's short link to a vault.
    expect(script).toContain('DASH_PREFIX="/v/$ONECLI_WORKSPACE_ID"');
    expect(script).toContain(
      "Your migrated keys are services in your vault now.",
    );
    expect(script).not.toContain("/w/");
    expect(script).not.toContain("/connections");
    expect(script).not.toMatch(/your agents|Grant /);
  });
});

describe("migrate-nanoclaw — the secret data step", () => {
  it("runs the data step BEFORE any config is touched", async () => {
    // The safety property: a failed migration must leave the user fully on v1.
    // The extractor heredoc, its abort (`exit 1`), and the no-container skip
    // all sit before the first mutation (the config.json rewrite).
    const script = await fetchScript();
    const dataStep = script.indexOf("Migrate local secrets to cloud");
    const abort = script.indexOf("Secret migration failed");
    const firstMutation = script.indexOf('printf \'{\n  "api-host"');
    expect(dataStep).toBeGreaterThan(-1);
    expect(abort).toBeGreaterThan(dataStep);
    expect(firstMutation).toBeGreaterThan(abort);
  });

  it("aborts the script when migration fails, and only then", async () => {
    const script = await fetchScript();
    // The failure arm exits; the no-container arm merely skips.
    expect(script).toContain("nothing has been changed");
    expect(script).toContain("exit 1");
    expect(script).toContain("skipping secret migration");
  });

  it("passes credentials via docker exec -e, never into the heredoc", async () => {
    const script = await fetchScript();
    expect(script).toContain(
      '-e MIGRATE_CLOUD_URL="$MIGRATE_URL" -e MIGRATE_CLOUD_KEY="$ONECLI_API_KEY"',
    );
    // Quoted delimiter: the shell must not expand anything inside the JS.
    expect(script).toContain("<<'ONECLI_MIGRATE_EOF'");
  });

  it("embeds syntactically valid Node (node --check)", async () => {
    const dir = scratchFolder("onecli-extractor-");
    const file = join(dir, "extractor.cjs");
    writeFileSync(file, SECRET_EXTRACTOR_JS);
    await expect(run("node", ["--check", file])).resolves.toBeTruthy();
  });

  it("never prints a secret value", () => {
    // Every output line in the extractor carries names/counts only. Pin the
    // one variable that ever holds plaintext out of all console calls.
    const consoleLines = SECRET_EXTRACTOR_JS.split("\n").filter((l) =>
      l.includes("console."),
    );
    for (const line of consoleLines) {
      expect(line).not.toContain("value");
      expect(line).not.toContain("encryptedValue");
    }
  });

  it("omits null fields from the import body (cloud rejects explicit null)", () => {
    expect(SECRET_EXTRACTOR_JS).toContain(
      "if (r.pathPattern) body.pathPattern",
    );
    expect(SECRET_EXTRACTOR_JS).toContain(
      "if (r.injectionConfig) body.injectionConfig",
    );
  });

  it("pre-checks existing names — the idempotency guard", () => {
    // POST /v1/secrets answers 201 for duplicate names; only this pre-check
    // makes re-running the script safe.
    expect(SECRET_EXTRACTOR_JS).toContain(
      'fetch(CLOUD_URL + "/v1/secrets", { headers })',
    );
    expect(SECRET_EXTRACTOR_JS).toContain("have.has(r.name)");
  });
});

// The script installs the LATEST CLI and then drives it under `set -e`. A
// command the CLI does not have ends the script on the spot with nothing
// said, after the secrets were moved and before the NanoClaw files are
// updated. So the script is held against the CLI's own command list, and
// then run to its end.
describe("migrate-nanoclaw: the script drives the CLI that is installed", () => {
  const KEY = `oc_${"b".repeat(64)}`;
  const keyed = async () => {
    const res = await app.request(
      `/nanoclaw?key=${KEY}&url=https://api.test.example`,
    );
    expect(res.status).toBe(200);
    return res.text();
  };
  const OLD_ENV =
    "FOO=1\nONECLI_URL=http://localhost:10254\nONECLI_API_KEY=old\n";
  const nanoclaw = { files: { "nanoclaw-test/.env": OLD_ENV } };
  const envAfter = (home: string) =>
    readFileSync(join(home, "nanoclaw-test", ".env"), "utf8");

  it("names only commands the CLI has, in what it runs and in what it tells a person to run", async () => {
    const named = onecliCommandsIn(await keyed());
    expect(named.filter((word) => !ONECLI_COMMANDS.includes(word))).toEqual([]);
    expect(named).toEqual(["login", "whoami"]);
  });

  it("gives the key on stdin, never as an argument", async () => {
    const script = await keyed();
    expect(script).toContain(
      `printf '%s' "$ONECLI_API_KEY" | onecli login --api-key - >/dev/null 2>&1`,
    );
    expect(script).not.toMatch(/--api-key\s+"?\$/);
  });

  it("runs to its end: signs the CLI in, updates the NanoClaw .env and says who is connected", async () => {
    const run = runServedScript(await keyed(), nanoclaw);
    expect(run.output).toContain("API key stored");
    expect(run.output).toContain("Connected as: ada@example.com");
    expect(run.output).toContain("Migrated to OneCLI Cloud!");
    expect(run.code).toBe(0);
    expect(run.cli).toEqual([
      "onecli login --api-key -",
      `stdin ${KEY}`,
      "onecli whoami --fields email",
    ]);
    expect(envAfter(run.home)).toBe(
      `FOO=1\nONECLI_URL=https://api.test.example\nONECLI_API_KEY=${KEY}\n`,
    );
  });

  it("a sign-in that fails is said, and the NanoClaw .env is still updated", async () => {
    const run = runServedScript(await keyed(), {
      ...nanoclaw,
      refuseLogin: true,
    });
    expect(run.output).toContain(
      "Warning: the OneCLI CLI could not sign in with this key.",
    );
    expect(run.output).not.toContain("API key stored");
    expect(run.output).toContain("Migrated to OneCLI Cloud!");
    expect(run.code).toBe(0);
    expect(envAfter(run.home)).toContain(`ONECLI_API_KEY=${KEY}\n`);
  });

  it("with no CLI on the machine the key file is written and the script still ends", async () => {
    const run = runServedScript(await keyed(), {
      ...nanoclaw,
      cliInstalled: false,
    });
    expect(run.output).toContain("API key stored");
    expect(run.code).toBe(0);
    expect(run.cli).toEqual([]);
    expect(
      readFileSync(join(run.home, ".onecli", "credentials", "api-key"), "utf8"),
    ).toBe(KEY);
  });
});

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CAN_SEAL } from "../../testing/crypto-stand-in";
import {
  dryRunNote,
  includable,
  NO_KEY_NOTE,
  parseArgs,
  startRefusal,
} from "./command";
import { runCommand } from "./main";
import { SHARED_CELLS } from "./rows";
import type { RewrapSummary } from "./run";

const cells = Object.values(SHARED_CELLS);

/** A backend with a key, and one with none. Names only, never a value. */
const KEYED = { canSeal: true, keySetting: "SOME_KEY_SETTING" };
const KEYLESS = { canSeal: false, keySetting: "SOME_KEY_SETTING" };

describe("the re-encrypt command's arguments", () => {
  it("with none, is a dry run", () => {
    expect(parseArgs([], cells)).toEqual({
      ok: true,
      apply: false,
      include: new Set(),
    });
  });

  it("--apply is a real run of the default tables", () => {
    expect(parseArgs(["--apply"], cells)).toEqual({
      ok: true,
      apply: true,
      include: new Set(),
    });
  });

  it("--include names a table that is off by default", () => {
    expect(includable(cells)).toEqual(["app_connections"]);
    expect(parseArgs(["--apply", "--include=app_connections"], cells)).toEqual({
      ok: true,
      apply: true,
      include: new Set(["app_connections"]),
    });
  });

  it.each([
    ["a table that is on by default", "--include=secrets"],
    ["a table that does not exist", "--include=users"],
    ["an empty name", "--include="],
    ["SQL", "--include=app_connections; DROP TABLE secrets"],
  ])("refuses --include with %s, and does not repeat it", (_name, arg) => {
    const parsed = parseArgs(["--apply", arg], cells);
    expect(parsed).toEqual({
      ok: false,
      message: "--include takes: app_connections",
    });
  });

  it("refuses any other argument, and does not repeat it", () => {
    // A pasted secret on the command line must not reach the log.
    const parsed = parseArgs(["sk-pasted-by-mistake"], cells);
    expect(parsed).toEqual({ ok: false, message: "unknown argument" });
  });
});

describe("the write format setting", () => {
  it("v1 refuses a real run, by the setting's name", () => {
    const refusal = startRefusal(true, "v1", KEYED);
    expect(refusal).toContain("SECRET_ENCRYPTION_FORMAT");
    expect(refusal).toContain("Nothing was read or written.");
  });

  it("v1 lets the dry run through: it writes nothing", () => {
    expect(startRefusal(false, "v1", KEYED)).toBeNull();
  });

  it("v2 refuses nothing", () => {
    expect(startRefusal(true, "v2", KEYED)).toBeNull();
    expect(startRefusal(false, "v2", KEYED)).toBeNull();
  });
});

describe("a backend with no key to seal with", () => {
  it("refuses a real run, by the name of the backend's key setting", () => {
    const refusal = startRefusal(true, "v2", KEYLESS);
    expect(refusal).toMatch(/^SOME_KEY_SETTING gives this server no key/);
    expect(refusal).toMatch(/Nothing was read or written\.$/);
  });

  it("lets the dry run through, with a note that a real run would refuse", () => {
    expect(startRefusal(false, "v2", KEYLESS)).toBeNull();
    expect(dryRunNote(false, KEYLESS)).toBe(NO_KEY_NOTE);
    expect(NO_KEY_NOTE).toBe("no current key: --apply would refuse");
  });

  it("a backend with a key gets no note and no refusal", () => {
    expect(dryRunNote(false, KEYED)).toBeNull();
    expect(dryRunNote(true, KEYED)).toBeNull();
    expect(startRefusal(true, "v2", KEYED)).toBeNull();
  });
});

/**
 * The whole command, with a walk that counts its calls. The walk is the
 * only thing that reads a row, so "the walk was never called" is "no row
 * was read".
 */
describe("the command refuses before it reads a row", () => {
  const clean: RewrapSummary = {
    apply: true,
    organizations: 0,
    cells: [],
    shortLived: { v2: {}, v1Local: 0, v1Envelope: 0, unknown: 0, unowned: 0 },
    stopped: false,
  };

  /** Runs the command against a stand-in backend, and records everything. */
  const command = async (
    args: string[],
    over: { canSeal?: boolean; summary?: RewrapSummary } = {},
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    let walks = 0;
    let cryptoCalls = 0;
    const code = await runCommand({
      args,
      cells,
      format: "v2",
      crypto: {
        encrypt: async () => {
          cryptoCalls += 1;
          return "";
        },
        decrypt: async () => {
          cryptoCalls += 1;
          return "";
        },
        ...CAN_SEAL,
        canSeal: () => over.canSeal ?? true,
      },
      keys: { local: false, envelope: true },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      walk: async (options) => {
        walks += 1;
        return { ...(over.summary ?? clean), apply: options.apply };
      },
    });
    return { code, out, err, walks, cryptoCalls };
  };

  it("--apply with no key: exit 2, one line, and the walk never starts", async () => {
    const run = await command(["--apply"], { canSeal: false });
    expect(run.code).toBe(2);
    expect(run.walks).toBe(0);
    expect(run.cryptoCalls).toBe(0);
    expect(run.out).toEqual([]);
    expect(run.err).toHaveLength(1);
    expect(run.err[0]).toMatch(/^TEST_STAND_IN_KEY gives this server no key/);
    expect(run.err[0]).toMatch(/Nothing was read or written\.$/);
  });

  it("--apply with a key walks once: the positive control", async () => {
    const run = await command(["--apply"]);
    expect(run.code).toBe(0);
    expect(run.walks).toBe(1);
    expect(run.err).toEqual([]);
  });

  it("the dry run with no key walks, and says first that a real run would refuse", async () => {
    const run = await command([], { canSeal: false });
    expect(run.walks).toBe(1);
    expect(run.out[0]).toBe(NO_KEY_NOTE);
    expect(run.out[1]).toBe("re-encrypt pass, dry run, nothing written");
    expect(run.err).toEqual([]);
  });

  it("a bad argument refuses before the key is even asked about", async () => {
    const run = await command(["--apply", "--nope"], { canSeal: false });
    expect(run.code).toBe(2);
    expect(run.walks).toBe(0);
    expect(run.err[0]).toBe("unknown argument");
    expect(run.err.join("\n")).not.toContain("--nope");
  });

  it("on exit 1 the error stream names how many rows were tried and kept", async () => {
    const counts = (v1Envelope: number) => ({
      v2: {},
      v1Local: 0,
      v1Envelope,
      unknown: 0,
      unowned: 0,
    });
    const run = await command(["--apply"], {
      summary: {
        ...clean,
        cells: [
          { label: "a.b", outcomes: { failed: 2 }, after: counts(2) },
          { label: "c.d", outcomes: { failed: 3 }, after: counts(3) },
        ],
      },
    });
    expect(run.code).toBe(1);
    expect(run.err).toEqual(["failed, kept: 5"]);
  });

  it("exit 1 with nothing failed still says so: the count is 0", async () => {
    const run = await command(["--apply"], {
      summary: { ...clean, stopped: true },
    });
    expect(run.code).toBe(1);
    expect(run.err).toEqual(["failed, kept: 0"]);
  });
});

/**
 * The pass is a one-shot command. It must never be reachable over HTTP: it
 * rewrites every organization's stored values, and no request is ever
 * allowed to start that.
 */
describe("the re-encrypt pass is never served", () => {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const apiSrc = join(here, "..", "..");
  const serverSrc = join(apiSrc, "..", "..", "..", "apps", "api-server", "src");
  const ENTRY = "ciphertext-rewrap.ts";

  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (name === "node_modules") return [];
      if (statSync(path).isDirectory()) return sources(path);
      return /\.tsx?$/.test(name) ? [path] : [];
    });

  /**
   * Files that import the pass: any module of this folder. Test files are
   * left out: they are in no build, so none can serve it.
   */
  const importers = (root: string, skip: (path: string) => boolean) =>
    sources(root)
      .filter((path) => !skip(path) && !/\.test\.tsx?$/.test(path))
      .filter((path) =>
        /from\s+"[^"]*services\/ciphertext-rewrap\/|import\("[^"]*services\/ciphertext-rewrap\//.test(
          readFileSync(path, "utf8"),
        ),
      )
      .map((path) => relative(root, path));

  it("nothing in the API package imports it but its own folder", () => {
    expect(importers(apiSrc, (path) => path.startsWith(here))).toEqual([]);
  });

  it("only the command's entry point imports it in the server", () => {
    expect(importers(serverSrc, () => false)).toEqual([ENTRY]);
  });

  it("the control: the same scan does find an import that is there", () => {
    // The data move is imported the same way by its own entry point.
    const found = sources(serverSrc).filter((path) =>
      /from\s+"[^"]*services\/vault-move\//.test(readFileSync(path, "utf8")),
    );
    expect(found.map((path) => relative(serverSrc, path))).toEqual([
      "vault-move.ts",
    ]);
  });

  it("the entry point starts no server", () => {
    const entry = readFileSync(join(serverSrc, ENTRY), "utf8");
    for (const word of ["createApiApp", "serve(", "hono", "listen("]) {
      expect(entry).not.toContain(word);
    }
    // And the server's own entry never loads the command.
    for (const file of ["index.ts", "serve.ts", "app.ts"]) {
      expect(readFileSync(join(serverSrc, file), "utf8")).not.toContain(
        "ciphertext-rewrap",
      );
    }
  });
});

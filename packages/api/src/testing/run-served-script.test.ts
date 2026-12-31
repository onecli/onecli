import { existsSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  prepareServedScriptStandIns,
  removeServedScriptStandIns,
  runServedScript,
} from "./run-served-script";

// Other test files make folders in the system's temp folder at the same
// time, so nothing here counts that folder. Each case holds the folders its
// own runs made, by path.
const left = (folders: string[]): string[] =>
  folders.filter((folder) => existsSync(folder));

const NOT_PREPARED = "call prepareServedScriptStandIns() in beforeAll first";

// The stand-ins are prepared in `beforeAll`, never inside a case: the first
// run of a new executable can take seconds on macOS, more than a case has.
describe("runServedScript leaves nothing behind", () => {
  describe("before the stand-ins are prepared", () => {
    it("refuses to run", () => {
      expect(() => runServedScript("exit 0\n")).toThrow(NOT_PREPARED);
    });
  });

  describe("a file's runs", () => {
    beforeAll(prepareServedScriptStandIns, 30_000);

    it("removes every run's home folder and the tools folder when the file is done", () => {
      const runs = [
        // The installer puts the CLI in ~/.local/bin, which is not on PATH yet.
        runServedScript('"$HOME/.local/bin/onecli" whoami\n'),
        runServedScript("exit 3\n", { cliInstalled: false }),
        runServedScript("curl -fsSL https://example.test\n", {
          files: { "notes/a.txt": "a" },
        }),
      ];
      expect(runs.map((run) => run.code)).toEqual([0, 3, 0]);
      const homes = runs.map((run) => run.home);
      // A run's tools are links into the one folder made for the file.
      const tools = new Set(
        homes.map((home) =>
          dirname(readlinkSync(join(home, ".shims", "curl"))),
        ),
      );
      expect(tools.size).toBe(1);
      expect(left([...homes, ...tools])).toEqual([...homes, ...tools]);

      removeServedScriptStandIns();

      expect(left([...homes, ...tools])).toEqual([]);
      // With the tools gone a new run must prepare again.
      expect(() => runServedScript("exit 0\n")).toThrow(NOT_PREPARED);
    });
  });

  describe("a second round after a removal", () => {
    beforeAll(prepareServedScriptStandIns, 30_000);

    it("starts clean and is removed too", () => {
      const home = runServedScript("exit 0\n").home;
      expect(left([home])).toEqual([home]);
      removeServedScriptStandIns();
      expect(left([home])).toEqual([]);
    });
  });
});

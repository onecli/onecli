import type { WriteFormat } from "../../lib/ciphertext-write-format";
import { WRITE_FORMAT_SETTING } from "../../lib/ciphertext-write-format";
import type { RewrapCell } from "./rows";

/**
 * The command line of the re-encrypt pass, apart from the process around
 * it, so the rules can be tested.
 *
 *   node apps/api-server/dist/ciphertext-rewrap.mjs
 *       dry run: counts, no write
 *   node apps/api-server/dist/ciphertext-rewrap.mjs --apply
 *       rewrite the default tables
 *   node apps/api-server/dist/ciphertext-rewrap.mjs --apply --include=<table>
 *       also a table that is off by default
 *
 * The text an operator reads names node and the entry, never a package
 * manager: a wrapper can change the exit code (`pnpm -s` turns the 2 of a
 * refusal into 1), and a deploy task waits on that code.
 *
 * The same command serves a person who starts it once and a deploy task
 * that waits on its exit code.
 */
export const USAGE =
  "usage: node apps/api-server/dist/ciphertext-rewrap.mjs " +
  "[--apply] [--include=<table>[,<table>]]";

export type ParsedArgs =
  | { ok: true; apply: boolean; include: ReadonlySet<string> }
  | { ok: false; message: string };

/** The tables a run may name with `--include`: the ones off by default. */
export const includable = (cells: readonly RewrapCell[]): string[] =>
  [
    ...new Set(cells.filter((c) => c.offByDefault).map((c) => c.liveTable)),
  ].sort();

export const parseArgs = (
  args: readonly string[],
  cells: readonly RewrapCell[],
): ParsedArgs => {
  let apply = false;
  const include = new Set<string>();
  const allowed = includable(cells);
  for (const arg of args) {
    if (arg === "--apply") {
      apply = true;
    } else if (arg.startsWith("--include=")) {
      for (const table of arg.slice("--include=".length).split(",")) {
        if (!allowed.includes(table)) {
          // The argument is not echoed: only the tables that may be named.
          return {
            ok: false,
            message: `--include takes: ${allowed.join(", ") || "nothing"}`,
          };
        }
        include.add(table);
      }
    } else {
      return { ok: false, message: "unknown argument" };
    }
  }
  return { ok: true, apply, include };
};

/** What the command knows about the key backend before it reads a row. */
export interface Sealing {
  /** The backend has a key to seal a new value with. */
  readonly canSeal: boolean;
  /** The name of the setting that gives the backend its key. */
  readonly keySetting: string;
}

/**
 * Why a run must not start, or null. Both refusals are for a real run
 * only. The dry run opens nothing and writes nothing, so it runs under any
 * setting.
 *
 * - Under the `v1` write setting a real run would be undone as it goes:
 *   the servers keep writing old values behind it.
 * - With no key to seal with, every row would be read and opened and none
 *   could be rewritten. A command that rewrites every stored credential
 *   does not start without its key.
 *
 * A message names a setting, never what it holds.
 */
export const startRefusal = (
  apply: boolean,
  format: WriteFormat,
  sealing: Sealing,
): string | null => {
  if (!apply) return null;
  if (format === "v1") {
    return (
      `${WRITE_FORMAT_SETTING} is "v1", so new values are still written in ` +
      "the old format. Unset it (or set it to v2) on every service first. " +
      "Nothing was read or written."
    );
  }
  if (!sealing.canSeal) {
    return (
      `${sealing.keySetting} gives this server no key to seal a value with: ` +
      "it is unset, or what it holds cannot be used. Set it to the key the " +
      "servers use, then run again. Nothing was read or written."
    );
  }
  return null;
};

/** What a dry run says first when a real run would refuse for the key. */
export const NO_KEY_NOTE = "no current key: --apply would refuse";

export const dryRunNote = (apply: boolean, sealing: Sealing): string | null =>
  !apply && !sealing.canSeal ? NO_KEY_NOTE : null;

import type { WriteFormat } from "../../lib/ciphertext-write-format";
import type { CryptoService } from "../../lib/crypto-types";
import { dryRunNote, parseArgs, startRefusal, USAGE } from "./command";
import type { OldFormatKeys } from "./rewrite";
import type { RewrapCell } from "./rows";
import {
  exitCodeOf,
  failedLine,
  runRewrap,
  summaryLines,
  type RewrapOptions,
  type RewrapSummary,
} from "./run";

/**
 * The re-encrypt command from its arguments to its exit code, apart from
 * the process around it (`apps/api-server/src/ciphertext-rewrap.ts`), so
 * the order of its steps can be tested: every refusal comes before the
 * walk, and the walk is the only thing that reads a row.
 */
export interface CommandInput {
  readonly args: readonly string[];
  readonly cells: readonly RewrapCell[];
  readonly format: WriteFormat;
  readonly crypto: CryptoService;
  readonly keys: OldFormatKeys;
  readonly shouldStop?: () => boolean;
  /** Where the lines go. The entry gives the two streams. */
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** The walk. Tests count its calls or narrow it to their own rows. */
  readonly walk?: (options: RewrapOptions) => Promise<RewrapSummary>;
}

/**
 * Exit 0: every value is in the current format. Exit 1: some are not, or
 * the run was stopped. The error stream then says how many rows were tried
 * and kept. Exit 2: refused, and nothing was read or written.
 */
export const runCommand = async (input: CommandInput): Promise<number> => {
  const parsed = parseArgs(input.args, input.cells);
  if (!parsed.ok) {
    input.err(parsed.message);
    input.err(USAGE);
    return 2;
  }
  // Asked of the backend itself: no key service call and no query.
  const sealing = {
    canSeal: input.crypto.canSeal(),
    keySetting: input.crypto.keySetting,
  };
  const refusal = startRefusal(parsed.apply, input.format, sealing);
  if (refusal) {
    input.err(refusal);
    return 2;
  }
  const note = dryRunNote(parsed.apply, sealing);
  if (note) input.out(note);

  const summary = await (input.walk ?? runRewrap)({
    apply: parsed.apply,
    include: parsed.include,
    crypto: input.crypto,
    keys: input.keys,
    cells: input.cells,
    shouldStop: input.shouldStop,
  });
  for (const line of summaryLines(summary)) input.out(line);
  const code = exitCodeOf(summary);
  if (code !== 0) input.err(failedLine(summary));
  return code;
};

import { db } from "@onecli/db";
import {
  assertSecretCrypto,
  ensureEditionDefaults,
  storedSecretBackend,
} from "@onecli/api";
import { writeFormat } from "@onecli/api/lib/ciphertext-write-format";
import { getCrypto } from "@onecli/api/providers";
import { runCommand } from "@onecli/api/services/ciphertext-rewrap/main";
import { rewrapCells } from "@onecli/api/services/ciphertext-rewrap/run";
import { apiHooks } from "@private/server";

/**
 * The re-encrypt pass: rewrites every stored value from an old format into
 * the current one.
 *
 *   node apps/api-server/dist/ciphertext-rewrap.mjs            # dry run
 *   node apps/api-server/dist/ciphertext-rewrap.mjs --apply
 *
 * Run it with node and this entry, from /app in the API image. Not
 * through a package manager, which can change the exit code.
 *
 * A one-shot command. It is never part of the server: nothing here starts
 * a listener, and no route imports the pass.
 *
 * Exit 0: every value is in the current format. Exit 1: some are not, or
 * the run was stopped (SIGTERM or SIGINT stops it between two batches, and
 * the next run goes on from there). On exit 1 the error stream also says
 * how many rows were tried and kept. Exit 2: it refused to start, and
 * nothing was read or written. A real run refuses with no key to seal
 * with. The dry run goes on, and says first that a real run would refuse.
 *
 * It prints counts, formats and key ids. Never a value, a key or a row id.
 */

const main = async (args: string[]): Promise<number> => {
  let backend: ReturnType<typeof storedSecretBackend>;
  let format: ReturnType<typeof writeFormat>;
  let cells: ReturnType<typeof rewrapCells>;
  let crypto: ReturnType<typeof getCrypto>;
  try {
    // The same hooks and the same key backend the server starts with.
    assertSecretCrypto(apiHooks);
    ensureEditionDefaults(apiHooks);
    backend = storedSecretBackend(apiHooks);
    // Read here, so a bad setting is a refusal to start (exit 2).
    format = writeFormat();
    cells = rewrapCells();
    crypto = getCrypto();
  } catch (error) {
    // A start check: its message is written for the operator and names a
    // setting, never what the setting holds.
    console.error(error instanceof Error ? error.message : "could not start");
    return 2;
  }

  let stop = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      stop = true;
    });
  }

  try {
    return await runCommand({
      args,
      cells,
      format,
      crypto,
      keys: { local: backend === "local", envelope: backend === "envelope" },
      shouldStop: () => stop,
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    });
  } catch (error) {
    // An error from the database or the key backend can carry what it
    // failed on, so only its kind is printed.
    const kind = error instanceof Error ? error.name : "error";
    const code =
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string"
        ? ` ${error.code}`
        : "";
    console.error(`re-encrypt pass stopped on an error: ${kind}${code}`);
    return 1;
  }
};

main(process.argv.slice(2))
  .then(async (code) => {
    await db.$disconnect();
    process.exit(code);
  })
  .catch(async () => {
    await db.$disconnect();
    process.exit(1);
  });

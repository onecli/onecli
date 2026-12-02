import { db } from "@onecli/db";
import { assertSecretCrypto, ensureEditionDefaults } from "@onecli/api";
import {
  formatLinkMismatches,
  linkMismatches,
} from "@onecli/api/services/vault-move";
import {
  exitCodeOf,
  runVaultMove,
  summaryLines,
} from "@onecli/api/services/vault-move/run";
import { apiHooks } from "@private/server";

/**
 * The data move from workspaces to vaults, run by hand.
 *
 *   node apps/api-server/dist/vault-move.mjs            # dry run
 *   node apps/api-server/dist/vault-move.mjs --apply
 *   node apps/api-server/dist/vault-move.mjs --check-links
 *
 * Run it with node and this entry, from /app in the API image. The image
 * has no package manager, and one can change the exit code.
 *
 * The dry run plans every organization and prints the plan, writing
 * nothing. `--apply` prints the same plan and writes exactly it, one
 * transaction per organization. An organization the plan cannot keep
 * equal is refused (ids only, exit 1). Other organizations still run.
 *
 * The organization's items. A build that can give a vault one of them
 * gives each vault exactly the organization's items its
 * agents hold today, by one row per item and vault, and changes no item.
 * A soft-deleted item is given to no vault. An item a workspace holds
 * stays the workspace's: one that the agents of several groups use
 * keeps the workspace one vault, with their grants merged. A build that cannot leaves the organization's
 * items unused (see below).
 *
 * `--check-links` lists every vault link and agent profile row whose
 * organization differs from its ends'. Exit 1 when there is
 * any.
 *
 * There is no before and after check. Agents from before 3.0 cannot
 * authenticate after it, and a workspace whose agents differ is merged
 * into one vault, which changes decisions on purpose (some become ask).
 * What the move keeps is each vault's access for the agents connected to
 * it later. The plan's own checks and the move's tests are the proof.
 */

const USAGE = "usage: vault-move [--apply | --check-links]";

const main = async (args: string[]): Promise<number> => {
  if (args.length > 1) {
    console.error(USAGE);
    return 2;
  }
  const [flag] = args;
  if (flag === "--check-links") {
    const rows = await linkMismatches(db);
    for (const line of formatLinkMismatches(rows)) console.log(line);
    console.log(`link mismatches: ${rows.length}`);
    return rows.length === 0 ? 0 : 1;
  }
  if (flag !== undefined && flag !== "--apply") {
    console.error(USAGE);
    return 2;
  }
  // The same hooks the server boots with, so a later copy step encrypts
  // with this build's backend. Refuses before any row with no key.
  assertSecretCrypto(apiHooks);
  ensureEditionDefaults(apiHooks);
  const mismatches = await linkMismatches(db);
  if (mismatches.length > 0) {
    for (const line of formatLinkMismatches(mismatches)) console.log(line);
    console.log(`link mismatches: ${mismatches.length}, nothing moved`);
    return 1;
  }
  const summary = await runVaultMove({
    apply: flag === "--apply",
    print: (line) => console.log(line),
    // Asked always: a build without the hook ignores it.
    linkOrganizationItems: true,
  });
  for (const line of summaryLines(summary)) console.log(line);
  return exitCodeOf(summary);
};

main(process.argv.slice(2))
  .then(async (code) => {
    await db.$disconnect();
    process.exit(code);
  })
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    await db.$disconnect();
    process.exit(1);
  });

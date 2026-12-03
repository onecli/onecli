import { vi } from "vitest";

/**
 * The limit for a test file that loads a large part of the `@onecli/api`
 * module graph cold, inside a test or a hook: the whole app
 * (`await import("../app")`), or `edition-defaults` after
 * `vi.resetModules()`.
 *
 * That load is real work, not a hang. Alone it takes 2 to 5 seconds. On a
 * machine that runs several suites at once it passes vitest's defaults (5 s
 * for a test, 10 s for a hook), and the file fails though nothing is wrong.
 * 30 s leaves room for the import and still fails a test that is truly
 * stuck. The pg suites have the same limit for the same reason
 * (`PG_PROOF_HOOK_TIMEOUT_MS`).
 */
export const COLD_IMPORT_TIMEOUT_MS = 30_000;

/**
 * Gives every test and hook of the calling file the cold-import limit. Call
 * it once at the top of the file, before any `describe`. It changes nothing
 * for other files: vitest keeps this setting per test file.
 */
export const allowColdImport = (): void => {
  vi.setConfig({
    testTimeout: COLD_IMPORT_TIMEOUT_MS,
    hookTimeout: COLD_IMPORT_TIMEOUT_MS,
  });
};

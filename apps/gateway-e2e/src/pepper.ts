/**
 * The suite's two credential peppers. Test values. No imports, so the
 * vitest config can read them before any module of the API is loaded.
 */

/** The pepper the gateway under test and the in-process API both use. */
export const E2E_PEPPER = "e2e-credential-pepper-0123456789abcdefghijklmnop";
/** An earlier pepper, for the rotation scenarios. */
export const E2E_PEPPER_EARLIER =
  "e2e-credential-pepper-earlier-0123456789abcdefgh";

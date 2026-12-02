import type { CiphertextOwner } from "../lib/ciphertext-v2";

/**
 * An owner for tests that seal or open old-format values, which open for
 * any owner. A test about owner binding builds its own owners instead.
 */
export const TEST_OWNER: CiphertextOwner = {
  orgId: "org-test",
  table: "test_table",
  rowId: "row-test",
  column: "test_column",
};

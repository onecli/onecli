import type { CiphertextOwner } from "@onecli/api/lib/ciphertext-v2";

/**
 * The owner of a seeded row's encrypted cell.
 *
 * A stored value is sealed for one owner: its organization, the row, and
 * the table and column it lives in. The gateway opens it for the owner it
 * works out from the row it read, so a fixture must seal for that same
 * owner or the gateway refuses the value.
 *
 * The table and column names are written out here on purpose, not imported
 * from the API. This suite is a black box over the gateway binary, so these
 * are a third, independent statement of the frozen names, next to the API's
 * (`lib/ciphertext-owners.ts`) and the gateway's (`crates/crypto` owners).
 * If one side renames, the suite fails.
 */
const CELLS = {
  secret: { table: "secrets", column: "encrypted_value" },
  appConnection: { table: "app_connections", column: "credentials" },
} as const;

/** The owner of a secret's value. */
export const secretOwner = (orgId: string, rowId: string): CiphertextOwner => ({
  orgId,
  rowId,
  ...CELLS.secret,
});

/** The owner of an app connection's credentials. */
export const connectionOwner = (
  orgId: string,
  rowId: string,
): CiphertextOwner => ({ orgId, rowId, ...CELLS.appConnection });

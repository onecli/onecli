import type { PrismaClient } from "@prisma/client";

import { E2E_PEPPER, storedHash } from "./credentials.js";

/**
 * An old API key (`oc_` or `oc_org_` and 64 hex), stored the only way one is
 * stored: a managing key row that holds its hash. No row holds the key.
 *
 * The gateway finds the row by the hash of the whole token, so the gateway
 * under test needs the pepper the row was hashed with. `startGateway` gives
 * it `E2E_PEPPER` unless a test says otherwise.
 */

/** What an old key could do: every route, the approval ones included. */
const OLD_KEY_PERMISSIONS = ["manage", "approve"];

export interface OldKeySeed {
  /** The row's id. A log line names the key by it, never by the key. */
  readonly id: string;
  /** The whole token, in the old shape. */
  readonly key: string;
  /** The person the key acts as. */
  readonly userId: string;
  readonly organizationId: string;
  /** The one workspace an `oc_` key reaches. null for an `oc_org_` key. */
  readonly workspaceId: string | null;
  /** Default: the row's id. */
  readonly name?: string;
  /** The pepper the hash is made with. Default: the suite's. */
  readonly pepperSecret?: string;
}

/** Writes the key's row and answers its id. */
export const seedOldKey = async (
  prisma: PrismaClient,
  seed: OldKeySeed,
): Promise<string> => {
  await prisma.managingKey.create({
    data: {
      id: seed.id,
      organizationId: seed.organizationId,
      userId: seed.userId,
      secretHash: storedHash(seed.key, seed.pepperSecret ?? E2E_PEPPER),
      name: seed.name ?? seed.id,
      permissions: OLD_KEY_PERMISSIONS,
      createdVia: "migrated",
      legacyWorkspaceId: seed.workspaceId,
    },
  });
  return seed.id;
};

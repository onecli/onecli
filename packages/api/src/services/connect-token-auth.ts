import { db } from "@onecli/db";
import {
  canHashCredentials,
  hashCredential,
  matchCredential,
  parseCredential,
} from "../lib/credentials";
import { logger } from "../lib/logger";

/**
 * Checks a bearer token as a vault's connect token. Kept apart from the
 * connect token service, which also reads vaults, so the route helper can
 * load it without loading them.
 *
 * `null` for every failure (not a connect token, unknown id, wrong secret,
 * turned off, and for a one-use token used or expired), so none can be
 * told apart. Looked up by the id inside the
 * token, then the hash is compared in constant time.
 */

/** A connect token that checked out. It names one vault and nothing else. */
export interface ConnectTokenPrincipal {
  /** The row's id. */
  id: string;
  /** The id inside the token. Safe to log. */
  tokenId: string;
  organizationId: string;
  vaultId: string;
  /** Who made the token. null once that person's account is gone. */
  createdByUserId: string | null;
  /**
   * true: the token makes one agent and then stops. The create marks it
   * used in its own transaction, so this check alone never spends it.
   */
  singleUse: boolean;
  /** Fixed on a one-use token. They win over what the caller sends. */
  agentName: string | null;
  provider: string | null;
}

/** As for a managing key: a hash under an old pepper moves to the current one. */
const rehashUnderCurrentPepper = (
  id: string,
  oldHash: string,
  token: string,
) => {
  void db.connectToken
    .updateMany({
      where: { id, secretHash: oldHash },
      data: { secretHash: hashCredential(token) },
    })
    .catch((err: unknown) => {
      logger.warn({ err, connectTokenRowId: id }, "could not rehash token");
    });
};

export const authenticateConnectToken = async (
  token: string,
  now: Date = new Date(),
): Promise<ConnectTokenPrincipal | null> => {
  const parsed = parseCredential(token);
  if (!parsed || parsed.kind !== "connect" || !canHashCredentials()) {
    return null;
  }
  const row = await db.connectToken.findUnique({
    where: { tokenId: parsed.tokenId },
    select: {
      id: true,
      tokenId: true,
      organizationId: true,
      vaultId: true,
      createdByUserId: true,
      secretHash: true,
      revokedAt: true,
      singleUse: true,
      expiresAt: true,
      usedAt: true,
      agentName: true,
      provider: true,
    },
  });
  if (!row) return null;
  const match = matchCredential(token, row.secretHash);
  if (!match) return null;
  if (row.revokedAt) return null;
  // A one-use token with no expiry is never made: refused, not trusted.
  if (
    row.singleUse &&
    (row.usedAt !== null ||
      row.expiresAt === null ||
      row.expiresAt.getTime() <= now.getTime())
  ) {
    return null;
  }
  if (match === "old") rehashUnderCurrentPepper(row.id, row.secretHash, token);
  return {
    id: row.id,
    tokenId: row.tokenId,
    organizationId: row.organizationId,
    vaultId: row.vaultId,
    createdByUserId: row.createdByUserId,
    singleUse: row.singleUse,
    agentName: row.agentName,
    provider: row.provider,
  };
};

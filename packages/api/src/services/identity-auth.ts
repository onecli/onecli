import { db } from "@onecli/db";
import {
  NO_ROW_HASH,
  canHashCredentials,
  matchCredential,
  parseCredential,
} from "../lib/credentials";
import { rehashUnderCurrentPepper, touchLastUsed } from "../lib/credential-use";
import { roleOf } from "../providers/access-check";
import { ServiceError } from "./errors";

/** What a dead auth key is told, whatever the reason: the same words as
 *  any other credential that does not check out. */
export const DEAD_AUTH_KEY_MESSAGE = "Invalid API key or token.";

export const IDENTITY_PAUSED_MESSAGE =
  "This identity is paused, so its auth keys do not work now. They work again when a person turns it on.";

/** 401 for an auth key that does not work, said as for an unknown one. */
export const deadAuthKeyError = (): ServiceError =>
  new ServiceError("UNAUTHENTICATED", DEAD_AUTH_KEY_MESSAGE);

/** 403 for a real auth key whose identity is paused, with the reason a
 *  client branches on. */
export const identityPausedError = (): ServiceError =>
  new ServiceError("FORBIDDEN", IDENTITY_PAUSED_MESSAGE, [
    { field: "", issue: "identity_paused", message: IDENTITY_PAUSED_MESSAGE },
  ]);

/**
 * Checks a bearer token as an identity's auth key (`oc_auth_...`). Kept
 * apart from the services that manage identities, so the route helper can
 * load it without loading the rest.
 *
 * `null` for every failure, so none can be told apart: another kind of
 * token, an unknown id, a wrong secret, a key that was revoked or ran out,
 * an identity that was deleted, a computer whose person left the
 * organization or is suspended. Looked up by the id inside the token, then
 * the hash is compared in constant time, before anything else about the row
 * is read.
 *
 * A computer acts for its person, as a managing key does: its person's
 * standing is asked on every call, so a departure or a suspension stops the
 * key at once, before any clean-up runs.
 */

/** Who owns an identity: a vault, or a person (their computer). */
export type IdentityOwner =
  | { kind: "vault"; vaultId: string }
  | { kind: "computer"; userId: string };

/** An identity whose auth key checked out. */
export type IdentityPrincipal = IdentityOwner & {
  identityId: string;
  /** The auth key that called. Safe to log. */
  authKeyId: string;
  organizationId: string;
  name: string;
};

/**
 * The owner of an identity's row. The database holds a row to exactly one
 * owner, so `null` is a row that cannot be: it is read as no identity.
 */
export const identityOwnerOf = (row: {
  vaultId: string | null;
  userId: string | null;
}): IdentityOwner | null => {
  if (row.vaultId !== null && row.userId === null) {
    return { kind: "vault", vaultId: row.vaultId };
  }
  if (row.userId !== null && row.vaultId === null) {
    return { kind: "computer", userId: row.userId };
  }
  return null;
};

/**
 * What an auth key is at `now`. `works` with its principal. `paused` only
 * for a key whose id AND secret check out and that would work but for its
 * identity being paused, so only the holder of a real key is told. null for
 * everything else.
 */
export type AuthKeyStanding =
  | { is: "works"; principal: IdentityPrincipal }
  | { is: "paused" };

export const authKeyStanding = async (
  token: string,
  now: Date = new Date(),
): Promise<AuthKeyStanding | null> => {
  const parsed = parseCredential(token);
  if (!parsed || parsed.kind !== "authKey" || !canHashCredentials()) {
    return null;
  }
  const row = await db.identityAuthKey.findUnique({
    where: { tokenId: parsed.tokenId },
    select: {
      id: true,
      organizationId: true,
      secretHash: true,
      expiresAt: true,
      revokedAt: true,
      identity: {
        select: {
          id: true,
          organizationId: true,
          vaultId: true,
          userId: true,
          name: true,
          disabledAt: true,
          deletedAt: true,
        },
      },
    },
  });
  // Compared for an id no key has too, so a guess at an id costs the same
  // as a guess at a secret.
  const match = matchCredential(token, row?.secretHash ?? NO_ROW_HASH);
  if (!row || !match) return null;
  if (row.revokedAt) return null;
  if (row.expiresAt.getTime() <= now.getTime()) return null;

  const { identity } = row;
  const owner = identityOwnerOf(identity);
  if (!owner || identity.deletedAt) return null;
  // The key and its identity sit in one organization (a composite key in
  // the database). Read again here, as every other fence is.
  if (identity.organizationId !== row.organizationId) return null;
  if (
    owner.kind === "computer" &&
    (await roleOf(owner.userId, row.organizationId)) === null
  ) {
    return null;
  }

  if (match === "old") {
    rehashUnderCurrentPepper(db.identityAuthKey, row.id, row.secretHash, token);
  }
  if (identity.disabledAt) return { is: "paused" };

  return {
    is: "works",
    principal: {
      ...owner,
      identityId: identity.id,
      authKeyId: row.id,
      organizationId: row.organizationId,
      name: identity.name,
    },
  };
};

/**
 * Records that an identity's auth key was used: on the key and on its
 * identity, at most once a minute each. Called once a route has let the
 * identity in, so a key refused on a route that is not for it is never
 * shown as used.
 */
export const recordAuthKeyUse = (
  principal: Pick<IdentityPrincipal, "authKeyId" | "identityId">,
  now: Date = new Date(),
): void => {
  touchLastUsed(db.identityAuthKey, principal.authKeyId, now);
  touchLastUsed(db.identity, principal.identityId, now);
};

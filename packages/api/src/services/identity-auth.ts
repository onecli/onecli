import { db } from "@onecli/db";
import { authKeyStands } from "../lib/auth-key-life";
import {
  NO_ROW_HASH,
  canHashCredentials,
  matchCredential,
  parseCredential,
} from "../lib/credentials";
import { rehashUnderCurrentPepper, touchLastUsed } from "../lib/credential-use";
import { roleOf } from "../providers/access-check";
import { isKeyPermission } from "../providers/types";
import type { KeyPermission } from "../providers/types";
import { ServiceError } from "./errors";

/** What a dead auth key or device key is told, whatever the reason: the
 *  same words as any other credential that does not check out. */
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
 * Checks a bearer token as an identity's key: a machine's auth key
 * (`oc_auth_...`) or a device's device key (`oc_device_...`). Kept apart
 * from the services that manage identities, so the route helper can load
 * it without loading the rest.
 *
 * `null` for every failure, so none can be told apart: another kind of
 * token, an unknown id, a wrong secret, a key that was revoked, ran out or
 * went unused too long (`authKeyStands`), an identity that was deleted, a
 * device whose person left the organization or is suspended, and a key of
 * one family that names an identity of the other. Looked up by the id
 * inside the token, then the hash is compared in constant time, before
 * anything else about the row is read.
 *
 * A device acts for its person, as a managing key does: its person's
 * standing is asked on every call, so a departure or a suspension stops the
 * key at once, before any clean-up runs.
 */

/** Who owns an identity: a vault (a machine), or a person (their device). */
export type IdentityOwner =
  | { kind: "machine"; vaultId: string }
  | { kind: "device"; userId: string };

/** An identity whose key checked out. */
export type IdentityPrincipal = IdentityOwner & {
  identityId: string;
  /** The key that called: an auth key, or a device key. Safe to log. */
  authKeyId: string;
  organizationId: string;
  name: string;
  /**
   * A device key's rights as its person: `manage`, or none for a key that
   * only starts agent sessions. Never `approve`. Empty for a machine.
   */
  permissions: readonly KeyPermission[];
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
    return { kind: "machine", vaultId: row.vaultId };
  }
  if (row.userId !== null && row.vaultId === null) {
    return { kind: "device", userId: row.userId };
  }
  return null;
};

/** The owner each key family may name: never the other one's. */
const FAMILY_OWNER = {
  authKey: "machine",
  device: "device",
} as const satisfies Record<string, IdentityOwner["kind"]>;

/**
 * A device key's rights, as stored. `approve` is never one of them. The
 * database refuses any other word too (a CHECK), so this keeps that rule in
 * the code as well, and gives the stored words their type.
 */
export const deviceRights = (stored: readonly string[]): KeyPermission[] =>
  stored.filter(
    (p): p is KeyPermission => isKeyPermission(p) && p !== "approve",
  );

/**
 * What an identity's key is at `now`. `works` with its principal. `paused`
 * only for a key whose id AND secret check out and that would work but for
 * its identity being paused, so only the holder of a real key is told.
 * null for everything else.
 */
export type IdentityKeyStanding =
  | { is: "works"; principal: IdentityPrincipal }
  | { is: "paused" };

export const identityKeyStanding = async (
  token: string,
  now: Date = new Date(),
): Promise<IdentityKeyStanding | null> => {
  const parsed = parseCredential(token);
  if (
    !parsed ||
    (parsed.kind !== "authKey" && parsed.kind !== "device") ||
    !canHashCredentials()
  ) {
    return null;
  }
  const row = await db.identityAuthKey.findUnique({
    where: { tokenId: parsed.tokenId },
    select: {
      id: true,
      organizationId: true,
      secretHash: true,
      permissions: true,
      expiresAt: true,
      lastUsedAt: true,
      createdAt: true,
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
  if (!authKeyStands(row, now)) return null;

  const { identity } = row;
  const owner = identityOwnerOf(identity);
  if (!owner || identity.deletedAt) return null;
  // The prefix names the family, and the family names the owner: an auth
  // key never stands for a device, nor a device key for a machine.
  if (owner.kind !== FAMILY_OWNER[parsed.kind]) return null;
  // The key and its identity sit in one organization (a composite key in
  // the database). Read again here, as every other fence is.
  if (identity.organizationId !== row.organizationId) return null;
  if (
    owner.kind === "device" &&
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
      permissions: owner.kind === "device" ? deviceRights(row.permissions) : [],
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

import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { makeCredential } from "../lib/credentials";
import { endSessionsOfAuthKeyInTx } from "./agent-session-end";
import type { EndedSessions } from "./agent-session-end";
import { isNameTaken } from "../lib/key-rules";
import { ServiceError, nameTakenError } from "./errors";
import type { IdentityPrincipal } from "./identity-auth";
import type { PageSlice } from "./vault-service";

/**
 * An identity's auth keys (`oc_auth_...`): made, listed and revoked. Every
 * query names the organization and the identity in its own `where`. The
 * caller has already checked the person may read or change the identity
 * (`identity-service.ts`): nothing here decides who may.
 *
 * The token is in the answer of the create only: the row holds its hash.
 * A key always ends. Its end, and its revoke, never end or shorten an
 * agent session, unless the person who revokes it asks for that.
 */

/** An auth key's name: 1 to this many characters. */
export const MAX_AUTH_KEY_NAME_LENGTH = 64;

/** An identity, as the auth key writes name it. */
export interface IdentityRef {
  id: string;
  organizationId: string;
}

/** An auth key that still checks out at `now`: not revoked, not run out. */
export const liveAuthKeyWhere = (now: Date) =>
  ({
    revokedAt: null,
    expiresAt: { gt: now },
  }) satisfies Prisma.IdentityAuthKeyWhereInput;

/** What every read returns. Never the token or its hash. */
const authKeySelect = {
  id: true,
  name: true,
  createdAt: true,
  expiresAt: true,
  lastUsedAt: true,
} as const satisfies Prisma.IdentityAuthKeySelect;

export type AuthKeyView = Prisma.IdentityAuthKeyGetPayload<{
  select: typeof authKeySelect;
}>;

const AUTH_KEY_NAME_TAKEN =
  "This identity already has an auth key with this name.";

const authKeyNotFound = () =>
  new ServiceError("NOT_FOUND", "Auth key not found.");

export interface CreateAuthKeyInput {
  identity: IdentityRef;
  name: string;
  /** An auth key always ends. */
  expiresAt: Date;
  /** The person who made it, or approved the sign-in that did. */
  createdByUserId: string | null;
  /** The API key the call was made with, when one was. */
  createdByKeyId: string | null;
}

/**
 * Makes an auth key for a live identity and returns it with its token. The
 * identity's row is held until the transaction ends, so it cannot be
 * deleted under the key being made. `NOT_FOUND` when the identity is
 * deleted or is not in this organization. A live key of the same name on
 * the identity is a 409.
 */
export const createAuthKeyInTx = async (
  tx: Prisma.TransactionClient,
  input: CreateAuthKeyInput,
): Promise<{ key: AuthKeyView; token: string }> => {
  const { id: identityId, organizationId } = input.identity;
  const held = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM identities WHERE id = ${identityId} AND organization_id = ${organizationId} AND deleted_at IS NULL FOR SHARE`;
  if (held.length === 0) {
    throw new ServiceError("NOT_FOUND", "Identity not found.");
  }
  const made = makeCredential("authKey");
  try {
    const key = await tx.identityAuthKey.create({
      data: {
        organizationId,
        identityId,
        tokenId: made.tokenId,
        secretHash: made.secretHash,
        name: input.name,
        expiresAt: input.expiresAt,
        createdByUserId: input.createdByUserId,
        createdByKeyId: input.createdByKeyId,
      },
      select: authKeySelect,
    });
    return { key, token: made.token };
  } catch (err) {
    if (isNameTaken(err)) throw nameTakenError(AUTH_KEY_NAME_TAKEN);
    throw err;
  }
};

/**
 * An identity's auth keys, newest first: the live ones and the ones that
 * ran out, never a revoked one.
 */
export const listAuthKeys = async (
  identity: IdentityRef,
  page: PageSlice<Prisma.IdentityAuthKeyWhereInput>,
): Promise<AuthKeyView[]> =>
  db.identityAuthKey.findMany({
    where: {
      AND: [
        page.where,
        {
          identityId: identity.id,
          organizationId: identity.organizationId,
          revokedAt: null,
        },
      ],
    },
    orderBy: page.orderBy,
    take: page.take,
    select: authKeySelect,
  });

/** An auth key that was revoked, and the sessions that ended with it. */
type RevokedAuthKey = AuthKeyView & EndedSessions;

/**
 * Revokes one auth key of an identity. `NOT_FOUND` when it is not this
 * identity's or was revoked already. The sessions it started keep running,
 * unless `endSessions` is set: then they end in this transaction, each
 * with its own audit row.
 */
export const revokeAuthKeyInTx = async (
  tx: Prisma.TransactionClient,
  identity: IdentityRef,
  keyId: string,
  options: { endSessions: boolean },
  now: Date,
): Promise<RevokedAuthKey> => {
  const [key] = await tx.identityAuthKey.updateManyAndReturn({
    where: {
      id: keyId,
      identityId: identity.id,
      organizationId: identity.organizationId,
      revokedAt: null,
    },
    data: { revokedAt: now },
    select: authKeySelect,
  });
  if (!key) throw authKeyNotFound();
  const ended = options.endSessions
    ? await endSessionsOfAuthKeyInTx(
        tx,
        {
          id: key.id,
          identityId: identity.id,
          organizationId: identity.organizationId,
        },
        now,
      )
    : { endedSessionVaultIds: [], endedSessionCount: 0 };
  return { ...key, ...ended };
};

/**
 * Revokes every auth key of these identities of one organization that is
 * not revoked. No session ends here. Answers how many were revoked.
 */
export const revokeAuthKeysOfIdentitiesInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  identityIds: readonly string[],
  now: Date,
): Promise<number> => {
  if (identityIds.length === 0) return 0;
  const { count } = await tx.identityAuthKey.updateMany({
    where: {
      organizationId,
      identityId: { in: [...identityIds] },
      revokedAt: null,
    },
    data: { revokedAt: now },
  });
  return count;
};

/** The auth keys an API key made, by that key's id, in its organization. */
const madeByKeyWhere = (organizationId: string, keyId: string) =>
  ({
    organizationId,
    createdByKeyId: keyId,
  }) satisfies Prisma.IdentityAuthKeyWhereInput;

/**
 * Revokes the auth keys one API key made, in that key's organization. No
 * session ends here. Answers how many were revoked.
 */
export const revokeAuthKeysMadeByKeyInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  keyId: string,
  now: Date,
): Promise<number> => {
  const { count } = await tx.identityAuthKey.updateMany({
    where: { ...madeByKeyWhere(organizationId, keyId), revokedAt: null },
    data: { revokedAt: now },
  });
  return count;
};

/**
 * How many live auth keys each of these API keys of one organization made,
 * by key id. One read for a page of keys.
 */
const liveAuthKeyCountsByKey = async (
  organizationId: string,
  keyIds: readonly string[],
  now: Date,
): Promise<Map<string, number>> => {
  if (keyIds.length === 0) return new Map();
  const rows = await db.identityAuthKey.groupBy({
    by: ["createdByKeyId"],
    where: {
      organizationId,
      createdByKeyId: { in: [...keyIds] },
      ...liveAuthKeyWhere(now),
      identity: { organizationId, deletedAt: null },
    },
    _count: { _all: true },
  });
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.createdByKeyId) counts.set(row.createdByKeyId, row._count._all);
  }
  return counts;
};

/**
 * These API keys of one organization, each with how many live auth keys it
 * made (`authKeyCount`): one read for a page.
 */
export const withAuthKeyCounts = async <K extends { id: string }>(
  organizationId: string,
  keys: readonly K[],
  now: Date = new Date(),
): Promise<(K & { authKeyCount: number })[]> => {
  const counts = await liveAuthKeyCountsByKey(
    organizationId,
    keys.map((key) => key.id),
    now,
  );
  return keys.map((key) => ({ ...key, authKeyCount: counts.get(key.id) ?? 0 }));
};

/** One API key, with how many live auth keys it made. */
export const withAuthKeyCount = async <K extends { id: string }>(
  organizationId: string,
  key: K,
  now: Date = new Date(),
): Promise<K & { authKeyCount: number }> => ({
  ...key,
  authKeyCount:
    (await liveAuthKeyCountsByKey(organizationId, [key.id], now)).get(key.id) ??
    0,
});

/**
 * The calling auth key revokes itself: only one that `onecli login` made,
 * which is a computer's. `CONFLICT` for a vault's identity's key, which
 * may be in use somewhere else. Its sessions keep running.
 */
export const revokeOwnAuthKeyInTx = async (
  tx: Prisma.TransactionClient,
  principal: Pick<
    IdentityPrincipal,
    "kind" | "identityId" | "authKeyId" | "organizationId"
  >,
  now: Date,
): Promise<RevokedAuthKey> => {
  if (principal.kind !== "computer") {
    throw new ServiceError(
      "CONFLICT",
      "This auth key was not made by onecli login.",
    );
  }
  return revokeAuthKeyInTx(
    tx,
    { id: principal.identityId, organizationId: principal.organizationId },
    principal.authKeyId,
    { endSessions: false },
    now,
  );
};

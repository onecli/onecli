import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { liveAuthKeyWhere } from "../lib/auth-key-life";
import { makeCredential } from "../lib/credentials";
import { endSessionsOfAuthKeyInTx } from "./agent-session-end";
import type { EndedSessions } from "./agent-session-end";
import { isNameTaken } from "../lib/key-rules";
import { ServiceError, nameTakenError } from "./errors";
import type { PageSlice } from "./vault-service";

/**
 * A machine identity's auth keys (`oc_auth_...`): made, listed and revoked.
 * Every query names the organization and the machine in its own `where`.
 * The caller has already checked the person may read or change the machine
 * (`identity-service.ts`): nothing here decides who may. A device's key
 * shares the table and is made and revoked by `device-service.ts` only.
 *
 * The token is in the answer of the create only: the row holds its hash.
 * An auth key made here has no end: it stops after 90 days unused
 * (`lib/auth-key-life.ts`). Its stop, and its revoke, never end or shorten
 * an agent session, unless the person who revokes it asks for that.
 */

/** An auth key's name: 1 to this many characters. */
export const MAX_AUTH_KEY_NAME_LENGTH = 64;

/** A machine, as the auth key reads and writes name it. */
export interface MachineRef {
  id: string;
  organizationId: string;
}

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
  "This machine identity already has an auth key with this name.";

const authKeyNotFound = () =>
  new ServiceError("NOT_FOUND", "Auth key not found.");

export interface CreateAuthKeyInput {
  machine: MachineRef;
  name: string;
  /**
   * When it ends. Null: never, and it stops after 90 days unused. Only a
   * sign-up's key before its claim ends: with its unclaimed account.
   */
  expiresAt: Date | null;
  /** The person who made it, or approved the sign-in that did. */
  createdByUserId: string | null;
  /** The API key the call was made with, when one was. */
  createdByKeyId: string | null;
}

/** A key just made: its view, and its token with the token's id. */
export interface MadeAuthKey {
  key: AuthKeyView;
  /** The key itself. Handed out once, never stored as it is. */
  token: string;
  /** The id inside the token. Safe to log. */
  tokenId: string;
}

/**
 * Makes an auth key for a live machine and returns it with its token. The
 * machine's row is held until the transaction ends, so it cannot be
 * deleted under the key being made. `NOT_FOUND` when the machine is
 * deleted, is a device, or is not in this organization. A live key of the
 * same name on the machine is a 409.
 */
export const createAuthKeyInTx = async (
  tx: Prisma.TransactionClient,
  input: CreateAuthKeyInput,
): Promise<MadeAuthKey> => {
  const { id: identityId, organizationId } = input.machine;
  const held = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM identities WHERE id = ${identityId} AND organization_id = ${organizationId} AND vault_id IS NOT NULL AND deleted_at IS NULL FOR SHARE`;
  if (held.length === 0) {
    throw new ServiceError("NOT_FOUND", "Machine identity not found.");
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
    return { key, token: made.token, tokenId: made.tokenId };
  } catch (err) {
    if (isNameTaken(err)) throw nameTakenError(AUTH_KEY_NAME_TAKEN);
    throw err;
  }
};

/** A person's claim of the auth key an agent's sign-up made. */
export interface AuthKeyClaim {
  /** The key, by its token's id, and the unclaimed organization it is in
   *  until now. */
  keyTokenId: string;
  fromOrganizationId: string;
  /** The person's new machine it moves onto. */
  machine: MachineRef;
  /** The person who claims. */
  createdByUserId: string;
}

/**
 * Moves a sign-up's auth key onto the machine its claim made: the token the
 * agent holds is the same, and from this write it is a key of that machine,
 * with no end. `null` when the key is not a live key of the unclaimed
 * organization any more (the agent deleted its sign-up). The caller then
 * throws, so the machine made for it is rolled back with its transaction.
 */
export const claimAuthKeyInTx = async (
  tx: Prisma.TransactionClient,
  claim: AuthKeyClaim,
  now: Date,
): Promise<AuthKeyView | null> => {
  const [key] = await tx.identityAuthKey.updateManyAndReturn({
    where: {
      tokenId: claim.keyTokenId,
      organizationId: claim.fromOrganizationId,
      ...liveAuthKeyWhere(now),
    },
    data: {
      organizationId: claim.machine.organizationId,
      identityId: claim.machine.id,
      expiresAt: null,
      createdByUserId: claim.createdByUserId,
    },
    select: authKeySelect,
  });
  return key ?? null;
};

/**
 * A machine's auth keys, newest first: the live ones and the ones that
 * ran out, never a revoked one.
 */
export const listAuthKeys = async (
  machine: MachineRef,
  page: PageSlice<Prisma.IdentityAuthKeyWhereInput>,
): Promise<AuthKeyView[]> =>
  db.identityAuthKey.findMany({
    where: {
      AND: [
        page.where,
        {
          identityId: machine.id,
          organizationId: machine.organizationId,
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
 * Revokes one auth key of a machine. `NOT_FOUND` when it is not this
 * machine's or was revoked already. The sessions it started keep running,
 * unless `endSessions` is set: then they end in this transaction, each
 * with its own audit row.
 */
export const revokeAuthKeyInTx = async (
  tx: Prisma.TransactionClient,
  machine: MachineRef,
  keyId: string,
  options: { endSessions: boolean },
  now: Date,
): Promise<RevokedAuthKey> => {
  const [key] = await tx.identityAuthKey.updateManyAndReturn({
    where: {
      id: keyId,
      identityId: machine.id,
      organizationId: machine.organizationId,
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
          identityId: machine.id,
          organizationId: machine.organizationId,
        },
        now,
      )
    : { endedSessionVaultIds: [], endedSessionCount: 0 };
  return { ...key, ...ended };
};

/**
 * Revokes every key of these identities of one organization that is not
 * revoked, of either family. No session ends here. Answers how many were
 * revoked.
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
      identity: { organizationId, deletedAt: null, vaultId: { not: null } },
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

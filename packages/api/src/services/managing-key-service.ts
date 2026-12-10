import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { isKeyPermission, type KeyPermission } from "../providers/types";
import {
  canHashCredentials,
  credentialHashCandidates,
  makeCredential,
  matchCredential,
  parseCredential,
} from "../lib/credentials";
import { rehashUnderCurrentPepper, touchLastUsed } from "../lib/credential-use";
import { isNameTaken } from "../lib/key-rules";
import { turnOffKeysInTx } from "./agent-session-end";
import { revokeAuthKeysMadeByKeyInTx } from "./auth-key-service";
import { ServiceError } from "./errors";
import { roleOf } from "../providers/access-check";
import { visibleWorkspacesWhere } from "./authorization-service";

export type KeyCreatedVia = "dashboard" | "api" | "cli_login" | "migrated";

/** How the row of an old plain key, kept hashed, is marked. */
export const MOVED_KEY_CREATED_VIA = "migrated" satisfies KeyCreatedVia;

/** What every read returns. Never the token or its hash. */
export const managingKeySelect = {
  id: true,
  name: true,
  permissions: true,
  createdVia: true,
  agentKind: true,
  createdAt: true,
  expiresAt: true,
  lastUsedAt: true,
} as const satisfies Prisma.ManagingKeySelect;

export type ManagingKeyView = Prisma.ManagingKeyGetPayload<{
  select: typeof managingKeySelect;
}>;

/**
 * A person's default workspace in one organization: the first they made
 * there, else the first they can open. A kept `/v1` call that needs a
 * workspace and names none lands here, the way today's CLI and install
 * scripts expect, until they send one. Two queries at most, fenced by the
 * same predicate as the workspace list.
 */
export const defaultWorkspaceIn = async (
  userId: string,
  organizationId: string,
): Promise<{ id: string; organizationId: string } | null> => {
  // No role: not an active member, who may open nothing.
  const role = await roleOf(userId, organizationId);
  if (!role) return null;
  const visible = visibleWorkspacesWhere(userId, organizationId, role);
  const first = (where: Prisma.WorkspaceWhereInput) =>
    db.workspace.findFirst({
      where,
      select: { id: true, organizationId: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  return (
    (await first({ AND: [visible, { createdByUserId: userId }] })) ??
    (await first(visible))
  );
};

export interface CreateManagingKeyInput {
  organizationId: string;
  userId: string;
  name: string;
  permissions: readonly KeyPermission[];
  /** null: no expiry. */
  expiresAt: Date | null;
  createdVia: KeyCreatedVia;
  /** For a `cli_login` key: which agent signed in. Unset: unknown. */
  agentKind?: string | null;
}

/**
 * Makes a key and returns it with its token. The token is in this answer
 * only: the row holds its hash. A live key with the same name for the same
 * person in the organization is a 409.
 */
export const createManagingKey = async (
  input: CreateManagingKeyInput,
  client: Prisma.TransactionClient = db,
): Promise<{ key: ManagingKeyView; token: string }> => {
  if (input.permissions.length === 0) {
    throw new ServiceError("UNPROCESSABLE", "A key needs a permission.");
  }
  const made = makeCredential("key");
  try {
    const key = await client.managingKey.create({
      data: {
        organizationId: input.organizationId,
        userId: input.userId,
        tokenId: made.tokenId,
        secretHash: made.secretHash,
        name: input.name,
        permissions: [...new Set(input.permissions)],
        createdVia: input.createdVia,
        agentKind: input.agentKind ?? null,
        expiresAt: input.expiresAt,
      },
      select: managingKeySelect,
    });
    return { key, token: made.token };
  } catch (err) {
    if (isNameTaken(err)) {
      throw new ServiceError(
        "CONFLICT",
        "You already have a key with this name.",
      );
    }
    throw err;
  }
};

const liveWhere = (organizationId: string, userId: string) => ({
  organizationId,
  userId,
  revokedAt: null,
});

/** One of the caller's live keys, or a 404. */
export const getManagingKey = async (
  organizationId: string,
  userId: string,
  id: string,
  client: Prisma.TransactionClient = db,
): Promise<ManagingKeyView> => {
  const key = await client.managingKey.findFirst({
    where: { id, ...liveWhere(organizationId, userId) },
    select: managingKeySelect,
  });
  if (!key) throw new ServiceError("NOT_FOUND", "Key not found.");
  return key;
};

/** The caller's live keys, newest first, with the paging parts given. */
export const listManagingKeys = async (
  organizationId: string,
  userId: string,
  page: {
    where: Prisma.ManagingKeyWhereInput;
    orderBy: [{ createdAt: "desc" }, { id: "desc" }];
    take: number;
  },
): Promise<ManagingKeyView[]> =>
  db.managingKey.findMany({
    where: { ...page.where, ...liveWhere(organizationId, userId) },
    orderBy: page.orderBy,
    take: page.take,
    select: managingKeySelect,
  });

/** A key that was turned off, and the vaults whose sessions ended with it. */
export type RevokedManagingKey = ManagingKeyView & {
  /** For the caller to tell the gateway after its commit. */
  endedSessionVaultIds: string[];
  /** How many sessions ended with it. Each has its own audit row. */
  endedSessionCount: number;
  /** How many auth keys it made were revoked with it. */
  revokedAuthKeyCount: number;
};

/**
 * Turns one of the caller's keys off for good. 404 when it is not theirs.
 * The credentials its person's own computer holds through it stop with it
 * (they are refused from then on anyway), so the computer's name is free
 * at once for the key that replaces it.
 *
 * `revokeAuthKeys`: the auth keys this key made are revoked in the same
 * transaction. Their sessions keep running, as after any auth key's revoke.
 */
export const revokeManagingKey = async (
  organizationId: string,
  userId: string,
  id: string,
  client: Prisma.TransactionClient = db,
  options: { revokeAuthKeys: boolean } = { revokeAuthKeys: false },
): Promise<RevokedManagingKey> => {
  const key = await getManagingKey(organizationId, userId, id, client);
  const now = new Date();
  // The agent sessions the key started end with it, in this transaction.
  const { count, endedSessionVaultIds, endedSessionCount } =
    await turnOffKeysInTx(
      client,
      { id, ...liveWhere(organizationId, userId) },
      now,
    );
  if (count === 0) throw new ServiceError("NOT_FOUND", "Key not found.");
  const revokedAuthKeyCount = options.revokeAuthKeys
    ? await revokeAuthKeysMadeByKeyInTx(client, organizationId, id, now)
    : 0;
  return {
    ...key,
    endedSessionVaultIds,
    endedSessionCount,
    revokedAuthKeyCount,
  };
};

/**
 * Turns off the key a call is made with, when `onecli login` made it: the
 * terminal it was handed to ends it when a new sign-in replaces it, so one
 * computer holds one login key. `CONFLICT` for any other key, which may be
 * in use somewhere else: those are revoked in Settings or by id.
 */
export const revokeOwnLoginKey = async (
  organizationId: string,
  userId: string,
  keyId: string,
  client: Prisma.TransactionClient = db,
): Promise<RevokedManagingKey> => {
  const key = await getManagingKey(organizationId, userId, keyId, client);
  if (key.createdVia !== ("cli_login" satisfies KeyCreatedVia)) {
    throw new ServiceError(
      "CONFLICT",
      "Only a key made by onecli login can revoke itself. Revoke this one in Settings > API keys.",
    );
  }
  return revokeManagingKey(organizationId, userId, keyId, client);
};

/** A key that checked out: who it acts for and what it may do. */
export interface ManagingKeyPrincipal {
  id: string;
  organizationId: string;
  userId: string;
  permissions: KeyPermission[];
  /** Set for a moved old `oc_` key: the one workspace it reaches. */
  legacyWorkspaceId: string | null;
  /** Set for a moved old key: which kind it was. */
  legacyScope: "workspace" | "organization" | null;
  /** How the key was made. */
  createdVia: string;
}

/**
 * Checks a bearer token as a managing key. `null` for every failure
 * (unknown id, wrong secret, revoked, expired, not a key), so none can be
 * told apart. An `oc_key_` token is looked up by its id, then its hash is
 * compared in constant time. An old `oc_` or `oc_org_` token is looked up
 * by the hash of the whole token.
 */
export const authenticateManagingKey = async (
  token: string,
  now: Date = new Date(),
): Promise<ManagingKeyPrincipal | null> => {
  const parsed = parseCredential(token);
  if (!parsed || !canHashCredentials()) return null;
  if (parsed.kind !== "key" && parsed.kind !== "legacy") return null;

  const select = {
    id: true,
    organizationId: true,
    userId: true,
    secretHash: true,
    permissions: true,
    legacyWorkspaceId: true,
    createdVia: true,
    expiresAt: true,
    revokedAt: true,
  } as const satisfies Prisma.ManagingKeySelect;
  const row =
    parsed.kind === "key"
      ? await db.managingKey.findUnique({
          where: { tokenId: parsed.tokenId },
          select,
        })
      : await db.managingKey.findFirst({
          where: { secretHash: { in: credentialHashCandidates(token) } },
          select,
        });
  if (!row) return null;
  const match = matchCredential(token, row.secretHash);
  if (!match) return null;
  if (row.revokedAt) return null;
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return null;
  // A moved old key must keep its old shape, and a new key its new one.
  if (
    (parsed.kind === "legacy") !==
    (row.createdVia === MOVED_KEY_CREATED_VIA)
  ) {
    return null;
  }

  touchLastUsed(db.managingKey, row.id, now);
  if (match === "old") {
    rehashUnderCurrentPepper(db.managingKey, row.id, row.secretHash, token);
  }
  return {
    id: row.id,
    organizationId: row.organizationId,
    userId: row.userId,
    permissions: row.permissions.filter(isKeyPermission),
    legacyWorkspaceId: row.legacyWorkspaceId,
    legacyScope: parsed.kind === "legacy" ? parsed.scope : null,
    createdVia: row.createdVia,
  };
};

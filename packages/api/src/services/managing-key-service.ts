import { Prisma, db } from "@onecli/db";
import type { KeyPermission } from "../providers/types";
import {
  canHashCredentials,
  credentialHashCandidates,
  hashCredential,
  makeCredential,
  matchCredential,
  parseCredential,
} from "../lib/credentials";
import { logger } from "../lib/logger";
import { ServiceError } from "./errors";
import { roleOf } from "../providers/access-check";
import { visibleWorkspacesWhere } from "./authorization-service";

export const DEFAULT_KEY_EXPIRY_DAYS = 90;
export const MAX_KEY_EXPIRY_DAYS = 365;

/** `lastUsedAt` is written at most once a minute per key. */
const LAST_USED_EVERY_MS = 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

export type KeyCreatedVia = "dashboard" | "api" | "cli_login" | "migrated";

/** How the data move marks the row of an old key it hashed. */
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
} as const;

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

/** `expiresInDays` (1 to 365, null for none, unset for the default) as a time. */
export const keyExpiry = (
  expiresInDays: number | null | undefined,
  now: Date = new Date(),
): Date | null => {
  if (expiresInDays === null) return null;
  const days = expiresInDays ?? DEFAULT_KEY_EXPIRY_DAYS;
  return new Date(now.getTime() + days * DAY_MS);
};

const isNameTaken = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError &&
  err.code === "P2002" &&
  JSON.stringify(err.meta ?? {}).includes("name");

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

/** Turns one of the caller's keys off for good. 404 when it is not theirs. */
export const revokeManagingKey = async (
  organizationId: string,
  userId: string,
  id: string,
  client: Prisma.TransactionClient = db,
): Promise<ManagingKeyView> => {
  const key = await getManagingKey(organizationId, userId, id, client);
  const { count } = await client.managingKey.updateMany({
    where: { id, ...liveWhere(organizationId, userId) },
    data: { revokedAt: new Date() },
  });
  if (count === 0) throw new ServiceError("NOT_FOUND", "Key not found.");
  return key;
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

const PERMISSION_SET: ReadonlySet<string> = new Set(["manage", "approve"]);
const isPermission = (p: string): p is KeyPermission => PERMISSION_SET.has(p);

const touchLastUsed = (id: string, now: Date) => {
  void db.managingKey
    .updateMany({
      where: {
        id,
        OR: [
          { lastUsedAt: null },
          { lastUsedAt: { lt: new Date(now.getTime() - LAST_USED_EVERY_MS) } },
        ],
      },
      data: { lastUsedAt: now },
    })
    .catch((err: unknown) => {
      logger.warn({ err, keyId: id }, "could not record key use");
    });
};

/**
 * A key that verified under an old pepper gets its hash rewritten under the
 * current one, in the background like `touchLastUsed`. The update is pinned
 * to the old hash, so a key revoked or rehashed meanwhile is left alone.
 * Once every key in use is rehashed, the old pepper value can be dropped.
 */
const rehashUnderCurrentPepper = (
  id: string,
  oldHash: string,
  token: string,
) => {
  void db.managingKey
    .updateMany({
      where: { id, secretHash: oldHash },
      data: { secretHash: hashCredential(token) },
    })
    .catch((err: unknown) => {
      logger.warn({ err, keyId: id }, "could not rehash key");
    });
};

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
  } as const;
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

  touchLastUsed(row.id, now);
  if (match === "old") rehashUnderCurrentPepper(row.id, row.secretHash, token);
  return {
    id: row.id,
    organizationId: row.organizationId,
    userId: row.userId,
    permissions: row.permissions.filter(isPermission),
    legacyWorkspaceId: row.legacyWorkspaceId,
    legacyScope: parsed.kind === "legacy" ? parsed.scope : null,
    createdVia: row.createdVia,
  };
};

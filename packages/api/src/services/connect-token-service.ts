import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { makeCredential } from "../lib/credentials";
import { ServiceError } from "./errors";
import type { PageSlice, VaultCaller } from "./vault-service";
import {
  assertVaultUsableForAgents,
  requireAgentVault,
} from "./vault-agent-rule";

/**
 * A vault's connect token (`oc_connect_...`): the standing value in the
 * vault's connect command. It makes one
 * agent on its own vault and does nothing else.
 *
 * One live token per vault. Making one turns the old one off at once, and
 * agents already connected stay connected. The token is in the create
 * answer only: the row holds its hash. Every query carries the caller's
 * organization.
 *
 * A vault also holds one-use tokens (`singleUse`), at the end of this
 * file: each connects one agent and then stops. The two kinds never touch
 * each other's rows: every read and write of the standing token says
 * `singleUse: false`, and every one of a one-use token says `true`.
 */

/** Who makes a token: the person, and their key if they used one. */
export type TokenCaller = VaultCaller & { keyId?: string };

/** What every read returns. Never the token or its hash. */
export interface ConnectTokenView {
  /** Whether the vault has a live connect token. */
  enabled: boolean;
  /** When the live token was made. null: none is live. */
  createdAt: Date | null;
  /** When the live token last connected an agent. null: never, or none is live. */
  lastUsedAt: Date | null;
}

const OFF: ConnectTokenView = {
  enabled: false,
  createdAt: null,
  lastUsedAt: null,
};

const liveSelect = {
  id: true,
  tokenId: true,
  createdAt: true,
  lastUsedAt: true,
} satisfies Prisma.ConnectTokenSelect;

/** The vault's live standing token. Never a one-use token. */
const liveWhere = (organizationId: string, vaultId: string) => ({
  organizationId,
  vaultId,
  singleUse: false,
  revokedAt: null,
});

/**
 * One writer per vault at a time, so two rotations in flight cannot both
 * leave a live token. Held until the transaction ends.
 */
const lockVaultToken = (tx: Prisma.TransactionClient, vaultId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`connect-token:${vaultId}`}))`;

/** Whether a vault the caller can use has a live connect token, and since when. */
export const getConnectToken = async (
  caller: VaultCaller,
  vaultId: string,
): Promise<ConnectTokenView> => {
  await assertVaultUsableForAgents(caller, vaultId);
  const live = await db.connectToken.findFirst({
    where: liveWhere(caller.organizationId, vaultId),
    select: liveSelect,
  });
  if (!live) return OFF;
  return {
    enabled: true,
    createdAt: live.createdAt,
    lastUsedAt: live.lastUsedAt,
  };
};

/** What a rotation did, for its audit row. Ids only. */
export interface MadeConnectToken {
  view: ConnectTokenView;
  /** The whole token. Shown once, never stored, logged or audited. */
  token: string;
  /** The new row's id and the id inside the token. Safe to log. */
  id: string;
  tokenId: string;
  /** The id inside the token this one replaced. null: there was none. */
  replacedTokenId: string | null;
}

/**
 * Runs `work` in one transaction and returns what it returned. The caller
 * of a write passes this in, so the write commits with whatever else the
 * caller puts in the same transaction (its audit row).
 */
export type InTransaction<T> = (
  work: (tx: Prisma.TransactionClient) => Promise<T>,
) => Promise<T>;

/**
 * Makes a vault's connect token and returns it once. A live one is turned
 * off in the same transaction, so the vault never has two.
 *
 * The check that the caller may use the vault runs before the transaction
 * opens. It reads on its own database connection, so run inside, each
 * rotation would hold one connection and wait for a second: with as many
 * rotations in flight as the pool has connections, none could finish.
 * Inside the transaction the vault is read again, fenced by organization.
 */
export const rotateConnectToken = async (
  caller: TokenCaller,
  vaultId: string,
  inTransaction: InTransaction<MadeConnectToken>,
): Promise<MadeConnectToken> => {
  await assertVaultUsableForAgents(caller, vaultId);
  return inTransaction((tx) => rotateChecked(caller, vaultId, tx));
};

/** The rotation itself, for a caller already checked against the vault. */
const rotateChecked = async (
  caller: TokenCaller,
  vaultId: string,
  tx: Prisma.TransactionClient,
): Promise<MadeConnectToken> => {
  await lockVaultToken(tx, vaultId);
  const vault = await requireAgentVault(caller.organizationId, vaultId, tx);
  const where = liveWhere(vault.organizationId, vault.vaultId);
  const old = await tx.connectToken.findFirst({
    where,
    select: { tokenId: true },
  });
  await tx.connectToken.updateMany({
    where,
    data: { revokedAt: new Date() },
  });
  const made = makeCredential("connect");
  const row = await tx.connectToken.create({
    data: {
      organizationId: vault.organizationId,
      vaultId: vault.vaultId,
      tokenId: made.tokenId,
      secretHash: made.secretHash,
      singleUse: false,
      createdByUserId: caller.userId,
      createdByKeyId: caller.keyId ?? null,
    },
    select: liveSelect,
  });
  return {
    view: { enabled: true, createdAt: row.createdAt, lastUsedAt: null },
    token: made.token,
    id: row.id,
    tokenId: row.tokenId,
    replacedTokenId: old?.tokenId ?? null,
  };
};

/** What turning a token off did, for its audit row. An id only. */
export interface RevokedConnectToken {
  /** The id inside the token that was turned off. Safe to log. */
  tokenId: string;
}

/**
 * Turns a vault's connect token off. Agents already connected stay
 * connected. `NOT_FOUND` when none is live.
 *
 * As with a rotation, the caller is checked against the vault before the
 * transaction opens, so the write holds one database connection.
 */
export const revokeConnectToken = async (
  caller: VaultCaller,
  vaultId: string,
  inTransaction: InTransaction<RevokedConnectToken>,
): Promise<RevokedConnectToken> => {
  await assertVaultUsableForAgents(caller, vaultId);
  return inTransaction((tx) => revokeChecked(caller, vaultId, tx));
};

/** The turn-off itself, for a caller already checked against the vault. */
const revokeChecked = async (
  caller: VaultCaller,
  vaultId: string,
  tx: Prisma.TransactionClient,
): Promise<RevokedConnectToken> => {
  await lockVaultToken(tx, vaultId);
  const where = liveWhere(caller.organizationId, vaultId);
  const live = await tx.connectToken.findFirst({
    where,
    select: { tokenId: true },
  });
  if (!live) {
    throw new ServiceError(
      "NOT_FOUND",
      "This vault has no connect token turned on.",
    );
  }
  await tx.connectToken.updateMany({
    where,
    data: { revokedAt: new Date() },
  });
  return { tokenId: live.tokenId };
};

// ── One-use tokens ───────────────────────────────────────────────────────

/** A vault holds at most this many live one-use tokens. */
export const MAX_LIVE_ONE_USE_TOKENS = 100;

/** A live one-use token. Never the token or its hash. */
export interface OneUseTokenView {
  /** The row's id. */
  id: string;
  vaultId: string;
  /** The name the agent gets. null: the connecting place names it. */
  name: string | null;
  /** The provider the agent gets. null: the connecting place may say. */
  provider: string | null;
  createdAt: Date;
  expiresAt: Date;
}

const oneUseSelect = {
  id: true,
  tokenId: true,
  vaultId: true,
  agentName: true,
  provider: true,
  createdAt: true,
  expiresAt: true,
} satisfies Prisma.ConnectTokenSelect;

type OneUseRow = Prisma.ConnectTokenGetPayload<{
  select: typeof oneUseSelect;
}>;

/**
 * A vault's live one-use tokens at `now`: not used, not expired, not
 * turned off. Never the standing token.
 */
const liveOneUseWhere = (
  organizationId: string,
  vaultId: string,
  now: Date,
) => ({
  organizationId,
  vaultId,
  singleUse: true,
  revokedAt: null,
  usedAt: null,
  expiresAt: { gt: now },
});

const toOneUseView = (row: OneUseRow): OneUseTokenView => {
  // Every one-use token is made with an expiry, and the reads here ask
  // for one that is still ahead.
  if (!row.expiresAt) {
    throw new Error("a one-use connect token has no expiry");
  }
  return {
    id: row.id,
    vaultId: row.vaultId,
    name: row.agentName,
    provider: row.provider,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
};

export interface MakeOneUseTokenInput {
  /** Fixed on the token: it wins over what the connecting place sends. */
  name?: string;
  provider?: string;
  /** How long the token works. The route holds it to 1 to 60. */
  expiresInMinutes: number;
}

/** What making a one-use token did, for its answer and its audit row. */
export interface MadeOneUseToken {
  view: OneUseTokenView;
  /** The whole token. Shown once, never stored, logged or audited. */
  token: string;
  /** The id inside the token. Safe to log. */
  tokenId: string;
}

/**
 * Makes a one-use connect token for a vault the caller can use, and
 * returns it once. The vault's standing token is not read or changed.
 * `CONFLICT` when the vault holds 100 live ones already.
 *
 * As with a rotation, the caller is checked against the vault before the
 * transaction opens, so the write holds one database connection.
 */
export const makeOneUseConnectToken = async (
  caller: TokenCaller,
  vaultId: string,
  input: MakeOneUseTokenInput,
  inTransaction: InTransaction<MadeOneUseToken>,
  now: Date = new Date(),
): Promise<MadeOneUseToken> => {
  await assertVaultUsableForAgents(caller, vaultId);
  return inTransaction(async (tx) => {
    // The vault's token lock: two creates cannot both pass the count.
    await lockVaultToken(tx, vaultId);
    const vault = await requireAgentVault(caller.organizationId, vaultId, tx);
    const live = await tx.connectToken.count({
      where: liveOneUseWhere(vault.organizationId, vault.vaultId, now),
    });
    if (live >= MAX_LIVE_ONE_USE_TOKENS) {
      throw new ServiceError(
        "CONFLICT",
        `This vault has ${MAX_LIVE_ONE_USE_TOKENS} one-use connect tokens waiting already. Use or turn off some, or wait for them to expire.`,
      );
    }
    const made = makeCredential("connect");
    const row = await tx.connectToken.create({
      data: {
        organizationId: vault.organizationId,
        vaultId: vault.vaultId,
        tokenId: made.tokenId,
        secretHash: made.secretHash,
        singleUse: true,
        expiresAt: new Date(now.getTime() + input.expiresInMinutes * 60_000),
        agentName: input.name ?? null,
        provider: input.provider ?? null,
        createdByUserId: caller.userId,
        createdByKeyId: caller.keyId ?? null,
      },
      select: oneUseSelect,
    });
    return { view: toOneUseView(row), token: made.token, tokenId: row.tokenId };
  });
};

/**
 * One page of the live one-use tokens of a vault the caller can use,
 * newest first. Never a token.
 */
export const listOneUseConnectTokens = async (
  caller: VaultCaller,
  vaultId: string,
  page: PageSlice<Prisma.ConnectTokenWhereInput>,
  now: Date = new Date(),
): Promise<OneUseTokenView[]> => {
  await assertVaultUsableForAgents(caller, vaultId);
  const rows = await db.connectToken.findMany({
    where: {
      AND: [page.where, liveOneUseWhere(caller.organizationId, vaultId, now)],
    },
    orderBy: page.orderBy,
    take: page.take,
    select: oneUseSelect,
  });
  return rows.map(toOneUseView);
};

/** What turning a one-use token off did, for its audit row. Ids only. */
export interface RevokedOneUseToken {
  id: string;
  /** The id inside the token. Safe to log. */
  tokenId: string;
}

/**
 * Turns one live one-use token of a vault off. `NOT_FOUND` when it is not
 * a live one-use token of that vault: used, expired, turned off already,
 * on another vault, or the vault's standing token.
 */
export const revokeOneUseConnectToken = async (
  caller: VaultCaller,
  vaultId: string,
  id: string,
  inTransaction: InTransaction<RevokedOneUseToken>,
  now: Date = new Date(),
): Promise<RevokedOneUseToken> => {
  await assertVaultUsableForAgents(caller, vaultId);
  return inTransaction(async (tx) => {
    const where = {
      id,
      ...liveOneUseWhere(caller.organizationId, vaultId, now),
    };
    const live = await tx.connectToken.findFirst({
      where,
      select: { id: true, tokenId: true },
    });
    // The write asks again: a connect that used the token first wins.
    const { count } = live
      ? await tx.connectToken.updateMany({
          where,
          data: { revokedAt: now },
        })
      : { count: 0 };
    if (!live || count === 0) {
      throw new ServiceError(
        "NOT_FOUND",
        "No such one-use connect token waiting on this vault.",
      );
    }
    return live;
  });
};

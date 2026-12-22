import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import {
  NO_ROW_HASH,
  canHashCredentials,
  matchCredential,
  parseCredential,
} from "../lib/credentials";
import {
  canUseVault,
  roleOf,
  usableVaultsWhere,
} from "../providers/access-check";
import { identityOwnerOf } from "./identity-auth";

/**
 * Checks a bearer token as an agent session's own token (`oc_agent_...`).
 * Kept apart from the service that starts sessions, so the route helper
 * can load it without loading the rest.
 *
 * `null` for every failure, so none can be told apart: another kind of
 * token, an unknown id, a wrong secret, a session that ended or ran out, a
 * row that does not hold together, or a starter that can no longer use
 * the vault. Looked up by the id inside the token, then the hash is compared in
 * constant time, before anything else about the row is read.
 *
 * A session works only while what started it can use its vault
 * (`starterMayUseVault`). That is asked on every use, so removing the
 * person, suspending them, taking the vault from them or pausing the
 * identity stops the sessions at once, and undoing it brings back the ones
 * that have not ended.
 *
 * It only reads. The gateway is where a token is used, so the gateway
 * records its use and moves its hash to a new pepper.
 */

/** A session whose token checked out. Everything it may reach. */
export interface AgentSessionPrincipal {
  sessionId: string;
  /** The id inside the token. Safe to log. */
  tokenId: string;
  organizationId: string;
  /** The one vault the session draws from. */
  vaultId: string;
  /** When the session stops by itself. null: it does not. */
  expiresAt: Date | null;
}

/** What of a session's row says whether it still works. */
export interface AgentSessionStanding {
  organizationId: string;
  vaultId: string;
  expiresAt: Date | null;
  endedAt: Date | null;
  startedByUserId: string | null;
  startedByIdentityId: string | null;
}

/** What of a session's row names its starter and its vault. */
type SessionStarter = Pick<
  AgentSessionStanding,
  "organizationId" | "vaultId" | "startedByUserId" | "startedByIdentityId"
>;

/** What of an identity's row says what it reaches. */
export interface StarterIdentity {
  vaultId: string | null;
  userId: string | null;
  disabledAt: Date | null;
  deletedAt: Date | null;
}

/**
 * How an identity reaches a vault: not at all (paused, deleted, a row that
 * does not hold together, or a machine identity asked about another
 * vault), by itself (a machine identity, on its own vault), or through its
 * person (a device reaches what its person can use). Read by the one
 * check below and by the page's form of it, so the two cannot disagree.
 */
const identityReach = (
  identity: StarterIdentity | undefined,
  vaultId: string,
): { by: "none" } | { by: "itself" } | { by: "person"; userId: string } => {
  if (!identity || identity.deletedAt || identity.disabledAt) {
    return { by: "none" };
  }
  const owner = identityOwnerOf(identity);
  if (!owner) return { by: "none" };
  if (owner.kind === "device") return { by: "person", userId: owner.userId };
  return owner.vaultId === vaultId ? { by: "itself" } : { by: "none" };
};

const starterIdentitySelect = {
  id: true,
  vaultId: true,
  userId: true,
  disabledAt: true,
  deletedAt: true,
} as const;

/**
 * Whether what started a session can use its vault now. The ONE place that
 * decides reach:
 * - a person: the access check says they can use the vault.
 * - a machine identity: it is in this organization, it belongs to this
 *   vault, and it is neither paused nor deleted.
 * - a device: the same, and its person can use the vault.
 * Nobody to answer for it (the account is gone) is no.
 */
export const starterMayUseVault = async (
  session: SessionStarter,
): Promise<boolean> => {
  const { organizationId, vaultId } = session;
  const vault = { id: vaultId, organizationId };
  if (session.startedByIdentityId) {
    const identity = await db.identity.findFirst({
      where: { id: session.startedByIdentityId, organizationId },
      select: starterIdentitySelect,
    });
    const reach = identityReach(identity ?? undefined, vaultId);
    if (reach.by === "none") return false;
    if (reach.by === "itself") return true;
    return canUseVault(reach.userId, vault);
  }
  if (!session.startedByUserId) return false;
  return canUseVault(session.startedByUserId, vault);
};

/**
 * In whose name a session's own questions are asked of the gateway: the
 * person who started it, or the person of the device that did. `itself`
 * for a session a machine identity started: there is no person. `none`
 * when the row is gone or nobody answers for it.
 *
 * Built on `identityReach`, as `starterMayUseVault` is, so the two cannot
 * disagree on who a starter is. It says who, not whether they can use the
 * vault: the session's token was judged by `starterMayUseVault` to get
 * here, and the gateway checks the person again. The row is read fenced by
 * the token's organization and vault.
 */
export const agentSessionPerson = async (
  principal: Pick<
    AgentSessionPrincipal,
    "sessionId" | "organizationId" | "vaultId"
  >,
): Promise<
  { by: "none" } | { by: "itself" } | { by: "person"; userId: string }
> => {
  const { sessionId, organizationId, vaultId } = principal;
  const session = await db.agentSession.findFirst({
    where: { id: sessionId, organizationId, vaultId },
    select: { startedByUserId: true, startedByIdentityId: true },
  });
  if (!session) return { by: "none" };
  if (session.startedByIdentityId) {
    const identity = await db.identity.findFirst({
      where: { id: session.startedByIdentityId, organizationId },
      select: starterIdentitySelect,
    });
    return identityReach(identity ?? undefined, vaultId);
  }
  if (!session.startedByUserId) return { by: "none" };
  return { by: "person", userId: session.startedByUserId };
};

/**
 * Whether a session still works at `now`: not ended, not run out, its
 * vault with its access record in its own organization, and its starter
 * still able to use that vault (`starterMayUseVault`). The one rule for it, asked of a token on
 * every use and of a held call before a person may release it.
 */
export const agentSessionWorks = async (
  row: AgentSessionStanding,
  now: Date,
): Promise<boolean> => {
  if (row.endedAt) return false;
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return false;
  // Nobody to answer for it: the starter's account is gone.
  if (!row.startedByUserId && !row.startedByIdentityId) return false;

  // The vault and its access record, each in the session's own
  // organization. A row that points into another organization, or a vault
  // with no access record, finds nothing here.
  const { organizationId, vaultId } = row;
  const link = await db.accessProfileVault.findFirst({
    where: {
      vaultId,
      organizationId,
      profile: { organizationId },
      vault: { organizationId },
    },
    select: { vaultId: true },
  });
  if (!link) return false;
  return starterMayUseVault(row);
};

/**
 * What a session's token is at `now`. `works` with its principal. `over`
 * or `paused` only for a token whose id AND secret check out, so only
 * the holder of the real token is told which: over (ended or run out,
 * for good) or paused (not over, but its starter cannot use the vault
 * now). null for everything else: no such id, a wrong secret, not a
 * session's token.
 */
export type AgentSessionTokenStanding =
  | { is: "works"; principal: AgentSessionPrincipal }
  | { is: "over" }
  | { is: "paused" };

export const agentSessionTokenStanding = async (
  token: string,
  now: Date = new Date(),
): Promise<AgentSessionTokenStanding | null> => {
  const parsed = parseCredential(token);
  if (!parsed || parsed.kind !== "agentSession" || !canHashCredentials()) {
    return null;
  }
  const row = await db.agentSession.findUnique({
    where: { tokenId: parsed.tokenId },
    select: {
      id: true,
      tokenId: true,
      organizationId: true,
      vaultId: true,
      secretHash: true,
      expiresAt: true,
      endedAt: true,
      startedByUserId: true,
      startedByIdentityId: true,
    },
  });
  // Compared for an id no session has too, so a guess at an id costs the
  // same as a guess at a secret.
  const matches =
    matchCredential(token, row?.secretHash ?? NO_ROW_HASH) !== null;
  if (!row || !matches) return null;
  if (row.endedAt) return { is: "over" };
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) {
    return { is: "over" };
  }
  if (!(await agentSessionWorks(row, now))) return { is: "paused" };
  const { organizationId, vaultId } = row;
  return {
    is: "works",
    principal: {
      sessionId: row.id,
      tokenId: row.tokenId,
      organizationId,
      vaultId,
      expiresAt: row.expiresAt,
    },
  };
};

/** Starters whose vaults are read at once, for a page of sessions. */
const STARTERS_AT_ONCE = 5;

/**
 * The identities that started these sessions, read inside the organization
 * in one query, by id. `read` runs that query with the `where` given here,
 * so the fence is said once, and picks its own columns. A deleted one is
 * read too, so its sessions still name it. None started any: no read.
 */
export const startingIdentitiesOf = async <T extends { id: string }>(
  organizationId: string,
  rows: readonly { startedByIdentityId: string | null }[],
  read: (where: Prisma.IdentityWhereInput) => Promise<T[]>,
): Promise<Map<string, T>> => {
  const ids = [
    ...new Set(
      rows
        .map((row) => row.startedByIdentityId)
        .filter((id): id is string => id !== null),
    ),
  ];
  if (ids.length === 0) return new Map();
  const identities = await read({ id: { in: ids }, organizationId });
  return new Map(identities.map((identity) => [identity.id, identity]));
};

/**
 * Which of these sessions of ONE organization do not work at `now`, by
 * id: the same answer as `agentSessionWorks` for each, for a page of a
 * list. One read for the vaults' access records, one for the identities
 * that started any of them, then two for each distinct person (their
 * standing, and which of the page's vaults they can use, by the access
 * check's own list rule), a few people at a time. A device counts as its
 * person. So the cost follows the people on the page, not its rows.
 *
 * A caller that has already read the identities that started these rows,
 * inside `organizationId`, passes them as `identitiesRead`, and they are not
 * read again. One that is missing from it reads as gone.
 */
export const agentSessionsNotWorking = async (
  organizationId: string,
  rows: readonly (AgentSessionStanding & { id: string })[],
  now: Date,
  identitiesRead?: ReadonlyMap<string, StarterIdentity>,
): Promise<Set<string>> => {
  const stopped = new Set<string>();
  const notOver = rows.filter(
    (row) =>
      row.endedAt === null &&
      (row.expiresAt === null || row.expiresAt.getTime() > now.getTime()) &&
      // A row of another organization is never read as working here.
      row.organizationId === organizationId,
  );
  const identities =
    identitiesRead ??
    (await startingIdentitiesOf(organizationId, notOver, (where) =>
      db.identity.findMany({ where, select: starterIdentitySelect }),
    ));
  // The sessions whose answer is a person's: started by that person, or by
  // their device. `startedByUserId` here is the person asked about.
  const open: { id: string; vaultId: string; startedByUserId: string }[] = [];
  // Started by a machine, which reaches its vault by itself: only the
  // vault's access record is left to ask.
  const byItself: { id: string; vaultId: string }[] = [];
  const considered = new Set(notOver.map((row) => row.id));
  for (const row of rows) {
    if (!considered.has(row.id)) stopped.add(row.id);
  }
  for (const row of notOver) {
    if (row.startedByIdentityId) {
      const reach = identityReach(
        identities.get(row.startedByIdentityId),
        row.vaultId,
      );
      if (reach.by === "none") stopped.add(row.id);
      else if (reach.by === "itself") byItself.push(row);
      else open.push({ ...row, startedByUserId: reach.userId });
    } else if (row.startedByUserId) {
      open.push({ ...row, startedByUserId: row.startedByUserId });
    } else {
      stopped.add(row.id);
    }
  }
  if (open.length === 0 && byItself.length === 0) return stopped;

  const vaultIds = [
    ...new Set([...open, ...byItself].map((row) => row.vaultId)),
  ];
  const links = await db.accessProfileVault.findMany({
    where: {
      vaultId: { in: vaultIds },
      organizationId,
      profile: { organizationId },
      vault: { organizationId },
    },
    select: { vaultId: true },
  });
  const withRecord = new Set(links.map((link) => link.vaultId));

  const vaultsOf = new Map<string, Set<string>>();
  for (const row of open) {
    const asked = vaultsOf.get(row.startedByUserId) ?? new Set<string>();
    asked.add(row.vaultId);
    vaultsOf.set(row.startedByUserId, asked);
  }
  const usable = new Map<string, Set<string>>();
  const starters = [...vaultsOf];
  for (let at = 0; at < starters.length; at += STARTERS_AT_ONCE) {
    await Promise.all(
      starters.slice(at, at + STARTERS_AT_ONCE).map(async ([userId, asked]) => {
        const role = await roleOf(userId, organizationId);
        const vaults =
          role === null
            ? []
            : await db.workspace.findMany({
                where: {
                  AND: [
                    usableVaultsWhere(userId, organizationId, role),
                    { id: { in: [...asked] }, organizationId },
                  ],
                },
                select: { id: true },
              });
        usable.set(userId, new Set(vaults.map((vault) => vault.id)));
      }),
    );
  }
  for (const row of open) {
    const works =
      withRecord.has(row.vaultId) &&
      (usable.get(row.startedByUserId)?.has(row.vaultId) ?? false);
    if (!works) stopped.add(row.id);
  }
  for (const row of byItself) {
    if (!withRecord.has(row.vaultId)) stopped.add(row.id);
  }
  return stopped;
};

/** The principal of a token that works, else null. */
export const authenticateAgentSession = async (
  token: string,
  now: Date = new Date(),
): Promise<AgentSessionPrincipal | null> => {
  const standing = await agentSessionTokenStanding(token, now);
  return standing?.is === "works" ? standing.principal : null;
};

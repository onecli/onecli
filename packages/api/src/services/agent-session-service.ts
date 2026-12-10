import { randomBytes } from "node:crypto";
import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { makeCredential } from "../lib/credentials";
import { escapeLike } from "../lib/like-escape";
import { getResourceHooks } from "../providers";
import type { AuthContext } from "../providers/types";
import {
  addSessionAccessInTx,
  removeSessionAccessInTx,
  resolveSessionAddition,
  resolveSessionServices,
  resolveSessionSources,
  sessionServiceCountsOf,
  sessionServicesOf,
  vaultsWhereServiceCounts,
} from "./agent-session-access";
import type {
  SessionServices,
  SessionServiceView,
} from "./agent-session-access";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
} from "./audit-service";
import { NAME_TAKEN_ISSUE, ServiceError, nameTakenError } from "./errors";
import { shownPerson } from "../lib/person-name";
import { vaultLogoUrlOrNull } from "./vault-logo-service";
import { endSessionInTx } from "./agent-session-end";
import { liveSessionWhere } from "./agent-session-live";
import {
  agentSessionsNotWorking,
  startingIdentitiesOf,
} from "./agent-session-auth";
import {
  deadAuthKeyError,
  identityOwnerOf,
  identityPausedError,
} from "./identity-auth";
import { readableIdentity } from "./identity-service";
import {
  assertVaultAccess,
  isCallingIdentity,
  shownVaultName,
  usableVaultsWhere,
} from "./vault-service";
import type { CallingIdentity, PageSlice } from "./vault-service";

/**
 * Agent sessions: a row of `agent_sessions` with a token of its own
 * (`oc_agent_...`), shown once when it starts. It belongs to one vault and
 * lists what it may use (`agent-session-access.ts`).
 *
 * A session is `ended` once `endedAt` is set, `expired` once `expiresAt`
 * has passed, else `live`. It works only while live and while its starter
 * can still use the vault (`agent-session-auth.ts`).
 *
 * Whoever can use a vault can see, start, change and end its sessions. A
 * session on a vault the caller cannot use is `NOT_FOUND`, the same as one
 * in another organization: one query answers both, so neither can be told
 * from a session that does not exist.
 *
 * An identity starts sessions on the vaults it reaches, and sees, changes
 * and ends only the ones it started: any other session is `NOT_FOUND` for
 * it. Three helpers are the only places that tell a person from an
 * identity: `usableVaultsWhere` (what the caller reaches),
 * `visibleSessionsWhere` (which sessions it sees) and `auditActorOf` (who
 * the audit row names).
 *
 * Every write and its audit row are one transaction, and the row carries
 * the vault, so the gateway drops what it cached for that vault after the
 * commit. No read and no audit row ever holds the token or its hash.
 */

export const MIN_SESSION_MS = 5 * 60 * 1000;
export const MAX_SESSION_MS = 90 * 24 * 60 * 60 * 1000;
/** How long a session runs when its start says nothing. */
export const DEFAULT_SESSION_MS = 60 * 60 * 1000;
export const MAX_SESSION_NAME_LENGTH = 64;

/** What a session's own row says: its end, and nothing about its starter. */
export type SessionStatus = "live" | "expired" | "ended";

/**
 * A session's status as a person or a key reads it. `paused`: its row is
 * not over, but its token does not work now, because its starter cannot
 * use the vault (taken off it, or suspended) or the vault has no access
 * record. It works again by itself when the starter can use the vault
 * again. Limits and counts go on counting a paused session: it is not
 * over, and it can come back any second.
 */
export const SHOWN_SESSION_STATUSES = [
  "live",
  "paused",
  "expired",
  "ended",
] as const;
export type ShownSessionStatus = (typeof SHOWN_SESSION_STATUSES)[number];

export const SESSION_VIAS = [
  "dashboard",
  "key",
  "request",
  "identity",
] as const;
export type SessionVia = (typeof SESSION_VIAS)[number];

/** The person or API key making the call, as the session rules read them. */
export type PersonSessionCaller = Pick<
  AuthContext,
  | "userId"
  | "userEmail"
  | "organizationId"
  | "scope"
  | "workspaceId"
  | "keyId"
  | "permissions"
>;

/** Who makes the call: a person (or their API key), or an identity. */
export type SessionCaller = PersonSessionCaller | CallingIdentity;

/**
 * The actor of a caller's audit row: the person, or the identity. An
 * identity's row names no person.
 */
const auditActorOf = (
  caller: SessionCaller,
): { userId: string; userEmail: string } | { identityId: string } =>
  isCallingIdentity(caller)
    ? { identityId: caller.identity.identityId }
    : { userId: caller.userId, userEmail: caller.userEmail };

/** The key a call was made with, for the audit row's metadata. Ids only. */
const viaOf = (
  caller: SessionCaller,
): { viaKeyId: string | null } | { viaAuthKeyId: string } =>
  isCallingIdentity(caller)
    ? { viaAuthKeyId: caller.identity.authKeyId }
    : { viaKeyId: caller.keyId ?? null };

/** The person a write is recorded against. An identity is no person. */
const personOf = (caller: SessionCaller): string | null =>
  isCallingIdentity(caller) ? null : caller.userId;

/** How a caller says when a session stops. Unset: the default hour. */
export type SessionEnd =
  | { in: number }
  | { at: Date }
  | { never: true }
  | undefined;

/** The identity that started a session. Its row stays after a delete. */
export interface SessionStartingIdentity {
  id: string;
  name: string;
  kind: "vault" | "computer";
  paused: boolean;
  deleted: boolean;
}

export interface SessionStartedBy {
  via: SessionVia;
  /**
   * The member's name, else their email. For a computer: its person. null:
   * the account is gone, or a vault's identity started it.
   */
  person: string | null;
  keyName: string | null;
  /** Only when the key is the caller's own. */
  yourKey: {
    id: string;
    login: boolean;
    agentKind: string | null;
    live: boolean;
  } | null;
  /** Set when an identity started it. null otherwise. */
  identity: SessionStartingIdentity | null;
}

/** A session as a list shows it: how many services, not which. */
export type AgentSessionSummaryView = Omit<AgentSessionView, "services">;

export interface AgentSessionView {
  id: string;
  name: string;
  vaultId: string;
  vault: { id: string; name: string; logoUrl: string | null };
  kind: string | null;
  provider: string | null;
  runtime: string | null;
  status: ShownSessionStatus;
  startedBy: SessionStartedBy;
  services: SessionServiceView[];
  serviceCount: number;
  createdAt: Date;
  expiresAt: Date | null;
  endedAt: Date | null;
  lastUsedAt: Date | null;
}

export { liveSessionWhere };

/** A session that is over at `now`: ended, or run out. */
const overSessionWhere = (now: Date): Prisma.AgentSessionWhereInput => ({
  OR: [{ endedAt: { not: null } }, { expiresAt: { lte: now } }],
});

export const sessionStatus = (
  row: { endedAt: Date | null; expiresAt: Date | null },
  now: Date,
): SessionStatus => {
  if (row.endedAt) return "ended";
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) {
    return "expired";
  }
  return "live";
};

const sessionSelect = {
  id: true,
  organizationId: true,
  name: true,
  vaultId: true,
  kind: true,
  provider: true,
  runtime: true,
  startedVia: true,
  startedByUserId: true,
  startedByKeyId: true,
  startedByIdentityId: true,
  createdAt: true,
  expiresAt: true,
  endedAt: true,
  lastUsedAt: true,
  startedBy: { select: { name: true, email: true } },
  vault: {
    select: {
      id: true,
      name: true,
      slug: true,
      logo: { select: { key: true } },
    },
  },
} satisfies Prisma.AgentSessionSelect;

type SessionRow = Prisma.AgentSessionGetPayload<{
  select: typeof sessionSelect;
}>;

const sessionNotFound = () =>
  new ServiceError("NOT_FOUND", "Agent session not found.");

const sessionOver = () =>
  new ServiceError("CONFLICT", "This agent session is over. Start a new one.");

const isVia = (value: string): value is SessionVia =>
  SESSION_VIAS.some((via) => via === value);

/** What a session's answer and its standing read of the identity that
 *  started it. */
const startingIdentitySelect = {
  id: true,
  name: true,
  vaultId: true,
  userId: true,
  disabledAt: true,
  deletedAt: true,
  user: { select: { name: true, email: true } },
} satisfies Prisma.IdentitySelect;

type StartingIdentityRow = Prisma.IdentityGetPayload<{
  select: typeof startingIdentitySelect;
}>;

const toStartingIdentity = (
  identity: StartingIdentityRow | undefined,
): SessionStartingIdentity | null => {
  const owner = identity ? identityOwnerOf(identity) : null;
  if (!identity || !owner) return null;
  return {
    id: identity.id,
    name: identity.name,
    kind: owner.kind,
    paused: identity.disabledAt !== null,
    deleted: identity.deletedAt !== null,
  };
};

/** The keys that started these sessions, read inside the organization. */
const keysOf = async (organizationId: string, rows: readonly SessionRow[]) => {
  const ids = [
    ...new Set(
      rows
        .map((row) => row.startedByKeyId)
        .filter((id): id is string => id !== null),
    ),
  ];
  if (ids.length === 0) return new Map<string, never>();
  const keys = await db.managingKey.findMany({
    where: { id: { in: ids }, organizationId },
    select: {
      id: true,
      userId: true,
      name: true,
      createdVia: true,
      agentKind: true,
      revokedAt: true,
      expiresAt: true,
    },
  });
  return new Map(keys.map((key) => [key.id, key]));
};

/**
 * The sessions of these rows that are not over and do not work now: the
 * token's own rule, asked for the whole page at once. `identities` are the
 * ones that started these rows, read once for the page.
 */
const pausedAmong = async (
  organizationId: string,
  rows: readonly SessionRow[],
  now: Date,
  identities: ReadonlyMap<string, StartingIdentityRow>,
): Promise<Set<string>> => {
  const open = rows.filter((row) => sessionStatus(row, now) === "live");
  return agentSessionsNotWorking(organizationId, open, now, identities);
};

/**
 * The views of these rows, with how many services each may use. The list
 * uses this: it counts in the database and loads no service.
 */
const toSummaryViews = async (
  caller: SessionCaller,
  rows: readonly SessionRow[],
  now: Date,
): Promise<AgentSessionSummaryView[]> => {
  const { organizationId } = caller;
  // Read once: the answer names them, and the standing asks what they reach.
  const startingIdentities = startingIdentitiesOf(
    organizationId,
    rows,
    (where) => db.identity.findMany({ where, select: startingIdentitySelect }),
  );
  const [counts, keys, identities, paused] = await Promise.all([
    sessionServiceCountsOf(organizationId, rows),
    keysOf(organizationId, rows),
    startingIdentities,
    startingIdentities.then((identities) =>
      pausedAmong(organizationId, rows, now, identities),
    ),
  ]);
  const viewer = personOf(caller);
  return rows.map((row) => {
    const key = row.startedByKeyId ? keys.get(row.startedByKeyId) : undefined;
    const identity = row.startedByIdentityId
      ? identities.get(row.startedByIdentityId)
      : undefined;
    // A computer's person is read from its row now, never copied.
    const personOfRow = row.startedBy ?? identity?.user;
    return {
      id: row.id,
      name: row.name,
      vaultId: row.vaultId,
      vault: {
        id: row.vault.id,
        name: shownVaultName(row.vault),
        logoUrl: vaultLogoUrlOrNull(row.vault.id, row.vault.logo),
      },
      kind: row.kind,
      provider: row.provider,
      runtime: row.runtime,
      status: paused.has(row.id) ? "paused" : sessionStatus(row, now),
      startedBy: {
        via: isVia(row.startedVia) ? row.startedVia : "dashboard",
        person: personOfRow ? shownPerson(personOfRow) : null,
        keyName: key?.name ?? null,
        // Another person's key id is never told, and an identity has none.
        yourKey:
          key && viewer !== null && key.userId === viewer
            ? {
                id: key.id,
                login: key.createdVia === "cli_login",
                agentKind: key.agentKind,
                live:
                  key.revokedAt === null &&
                  (key.expiresAt === null ||
                    key.expiresAt.getTime() > now.getTime()),
              }
            : null,
        identity: toStartingIdentity(identity),
      },
      serviceCount: counts.get(row.id) ?? 0,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      endedAt: row.endedAt,
      lastUsedAt: row.lastUsedAt,
    };
  });
};

/** One session's view, with its services by name. */
const toView = async (
  caller: SessionCaller,
  row: SessionRow,
  now: Date,
): Promise<AgentSessionView> => {
  const [[summary], services] = await Promise.all([
    toSummaryViews(caller, [row], now),
    sessionServicesOf(caller.organizationId, [row]),
  ]);
  if (!summary) throw sessionNotFound();
  const list = services.get(row.id) ?? [];
  return { ...summary, services: list, serviceCount: list.length };
};

/**
 * The `where` of the sessions a caller can see: on a vault they can use,
 * in their organization. An identity sees only the ones it started, so
 * another's session is not found for it. Named in the query itself.
 */
const visibleSessionsWhere = async (
  caller: SessionCaller,
): Promise<Prisma.AgentSessionWhereInput> => ({
  organizationId: caller.organizationId,
  ...(isCallingIdentity(caller)
    ? { startedByIdentityId: caller.identity.identityId }
    : {}),
  vault: {
    AND: [
      await usableVaultsWhere(caller),
      { organizationId: caller.organizationId },
    ],
  },
});

export const listAgentSessions = async (
  caller: SessionCaller,
  filters: {
    vaultId?: string;
    q?: string;
    status?: "live" | "ended";
    /** A service or a source: only the sessions that were given it. */
    serviceId?: string;
    /** Only the sessions this identity started. */
    identityId?: string;
  },
  page: PageSlice<Prisma.AgentSessionWhereInput>,
  now: Date = new Date(),
): Promise<AgentSessionSummaryView[]> => {
  // As every list with ?vault= answers: a vault of another organization is
  // not found, and one of yours that you cannot use is refused.
  if (filters.vaultId) await assertVaultAccess(caller, filters.vaultId);
  // The same for ?identity=: one the caller cannot reach is not found. An
  // identity reaches itself and no other.
  if (filters.identityId) {
    if (isCallingIdentity(caller)) {
      if (filters.identityId !== caller.identity.identityId) {
        throw new ServiceError("NOT_FOUND", "Identity not found.");
      }
    } else {
      await readableIdentity(caller, filters.identityId);
    }
  }
  const rows = await db.agentSession.findMany({
    where: {
      AND: [
        page.where,
        await visibleSessionsWhere(caller),
        filters.vaultId ? { vaultId: filters.vaultId } : {},
        filters.identityId ? { startedByIdentityId: filters.identityId } : {},
        filters.q
          ? { name: { contains: escapeLike(filters.q), mode: "insensitive" } }
          : {},
        filters.status === "live" ? liveSessionWhere(now) : {},
        filters.status === "ended" ? overSessionWhere(now) : {},
        // Always inside the sessions the caller sees, so an id of another
        // organization or vault, or one that names nothing, finds no
        // session and answers the same empty page. A row counts only in
        // a vault whose fence holds the service, as in a session's own
        // list of services.
        filters.serviceId
          ? {
              vaultId: {
                in: await vaultsWhereServiceCounts(
                  caller.organizationId,
                  filters.serviceId,
                ),
              },
              access: {
                some: {
                  organizationId: caller.organizationId,
                  OR: [
                    { secretId: filters.serviceId },
                    { appConnectionId: filters.serviceId },
                    { externalSourceId: filters.serviceId },
                  ],
                },
              },
            }
          : {},
      ],
    },
    orderBy: page.orderBy,
    take: page.take,
    select: sessionSelect,
  });
  return toSummaryViews(caller, rows, now);
};

const findVisible = async (
  caller: SessionCaller,
  id: string,
  client: Prisma.TransactionClient = db,
): Promise<SessionRow> => {
  const row = await client.agentSession.findFirst({
    where: { AND: [{ id }, await visibleSessionsWhere(caller)] },
    select: sessionSelect,
  });
  if (!row) throw sessionNotFound();
  return row;
};

export const getAgentSession = async (
  caller: SessionCaller,
  id: string,
  now: Date = new Date(),
): Promise<AgentSessionView> => {
  return toView(caller, await findVisible(caller, id), now);
};

// ── Starting ─────────────────────────────────────────────────────────────

/** Checks an end date against the window. `UNPROCESSABLE` outside it. */
export const assertSessionEnd = (expiresAt: Date, now: Date): void => {
  const ahead = expiresAt.getTime() - now.getTime();
  if (Number.isNaN(ahead) || ahead < MIN_SESSION_MS || ahead > MAX_SESSION_MS) {
    throw new ServiceError(
      "UNPROCESSABLE",
      "A session ends at least 5 minutes and at most 90 days ahead.",
    );
  }
};

/** What a caller asked for, as a time. null: until someone ends it. */
export const sessionEndOf = (end: SessionEnd, now: Date): Date | null => {
  if (end === undefined) return new Date(now.getTime() + DEFAULT_SESSION_MS);
  if ("never" in end) return null;
  const at = "at" in end ? end.at : new Date(now.getTime() + end.in * 1000);
  assertSessionEnd(at, now);
  return at;
};

/**
 * A session a key starts never runs past the key: its end is moved in to
 * the key's. The key's row is locked first and read after, and the lock is
 * held until the start commits. So a revoke that crosses this start either
 * came first (the key reads revoked here and starts nothing) or waits for
 * the commit, and then sees the new session and ends it. Without the lock
 * the revoke could commit between this read and the start's commit, and
 * leave a live session of a revoked key.
 */
const capAtKey = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  keyId: string,
  wanted: Date | null,
  now: Date,
): Promise<Date | null> => {
  await tx.$queryRaw`
    SELECT id FROM managing_keys
     WHERE id = ${keyId} AND organization_id = ${organizationId}
       FOR SHARE`;
  const key = await tx.managingKey.findFirst({
    where: { id: keyId, organizationId, revokedAt: null },
    select: { expiresAt: true },
  });
  // Revoked or run out since the call was let in: it starts nothing.
  if (!key || (key.expiresAt && key.expiresAt.getTime() <= now.getTime())) {
    throw new ServiceError("FORBIDDEN", "This key no longer works.");
  }
  if (key.expiresAt === null) return wanted;
  if (wanted === null || wanted.getTime() > key.expiresAt.getTime()) {
    return key.expiresAt;
  }
  return wanted;
};

/**
 * One name writer per vault at a time, so two starts with one name cannot
 * both pass the check. Held until the transaction ends.
 */
const lockVaultNames = (tx: Prisma.TransactionClient, vaultId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-session-name:${vaultId}`}))`;

/**
 * One start per organization at a time, so two starts cannot both pass the
 * plan's limit. Held until the transaction ends.
 */
const lockSessionLimit = (
  tx: Prisma.TransactionClient,
  organizationId: string,
) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-session-limit:${organizationId}`}))`;

const nameTaken = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
  name: string,
  now: Date,
  exceptId?: string,
): Promise<boolean> =>
  (await tx.agentSession.count({
    where: {
      organizationId,
      vaultId,
      name,
      ...(exceptId ? { id: { not: exceptId } } : {}),
      ...liveSessionWhere(now),
    },
  })) > 0;

const NAME_TAKEN =
  "An agent session on this vault that is not over (live or paused) already has this name.";

/**
 * Each cause of a 409 carries its own detail, so a client tells them apart
 * without reading the sentence.
 */
export const SESSION_ISSUES = {
  nameTaken: NAME_TAKEN_ISSUE,
  vaultNameAmbiguous: "ambiguous",
  noAccessRecord: "no_access_record",
} as const;

const conflict = (field: string, issue: string, message: string) =>
  new ServiceError("CONFLICT", message, [{ field, issue, message }]);

const pickName = async (
  tx: Prisma.TransactionClient,
  input: {
    organizationId: string;
    vaultId: string;
    name?: string;
    kind?: string | null;
    runtime?: string | null;
  },
  now: Date,
): Promise<string> => {
  const { organizationId, vaultId } = input;
  if (input.name !== undefined) {
    if (await nameTaken(tx, organizationId, vaultId, input.name, now)) {
      throw nameTakenError(NAME_TAKEN);
    }
    return input.name;
  }
  const stem = input.kind ?? input.runtime ?? "agent";
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const name = `${stem}-${randomBytes(2).toString("hex")}`;
    if (!(await nameTaken(tx, organizationId, vaultId, name, now))) {
      return name;
    }
  }
  throw new ServiceError(
    "CONFLICT",
    "Could not pick a free name. Send a name.",
  );
};

/** The vault is in the organization and has its access record. */
const assertVaultTakesSessions = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
): Promise<void> => {
  const link = await tx.accessProfileVault.findFirst({
    where: { vaultId, organizationId, vault: { organizationId } },
    select: { vaultId: true },
  });
  if (link) return;
  const vault = await tx.workspace.count({
    where: { id: vaultId, organizationId },
  });
  if (vault === 0) throw new ServiceError("NOT_FOUND", "Vault not found.");
  throw conflict(
    "vaultId",
    SESSION_ISSUES.noAccessRecord,
    "This vault cannot take agent sessions. Make a new vault.",
  );
};

/**
 * Every refusal `startAgentSessionInTx` can give, and nothing made: for a
 * person who approves a start that happens later. The vault is in the
 * organization (`NOT_FOUND`) and has its access record (`CONFLICT`), the
 * plan's limit has room, and no live session on the vault has `name` when
 * one is sent (`CONFLICT`). It takes no lock: the start asks again under
 * its own, so a pass here is no promise.
 */
export const assertCanStartAgentSessionInTx = async (
  tx: Prisma.TransactionClient,
  input: { organizationId: string; vaultId: string; name?: string },
  now: Date,
): Promise<void> => {
  const { organizationId, vaultId, name } = input;
  await assertVaultTakesSessions(tx, organizationId, vaultId);
  await getResourceHooks().beforeStartAgentSession(tx, organizationId, now);
  if (
    name !== undefined &&
    (await nameTaken(tx, organizationId, vaultId, name, now))
  ) {
    throw nameTakenError(NAME_TAKEN);
  }
};

export interface NewSessionInput {
  organizationId: string;
  vaultId: string;
  /** Unset: the server picks `<kind or runtime>-<4 hex>`. */
  name?: string;
  kind?: string | null;
  provider?: string | null;
  runtime?: string | null;
  /** null: until someone ends it. Already inside the window. */
  expiresAt: Date | null;
  starter: NewSessionStarter;
  services: SessionServices;
}

/**
 * What starts a session, as exactly one of these, so a mix the row may not
 * hold (a person with an identity, an API key with an auth key) cannot be
 * written:
 * - a person, in the dashboard or by approving a request;
 * - a person through the API key the call was made with;
 * - an identity through the auth key that called. Its person, if it has
 *   one, is read from the identity's row and never copied to the session.
 */
export type NewSessionStarter =
  | { via: "dashboard" | "request"; userId: string }
  | { via: "key"; userId: string; keyId: string }
  | { via: "identity"; identityId: string; authKeyId: string };

/** The starter's five columns of a session's row. */
const starterColumns = (starter: NewSessionStarter) => {
  const none = {
    startedByUserId: null,
    startedByKeyId: null,
    startedByIdentityId: null,
    startedByAuthKeyId: null,
  };
  switch (starter.via) {
    case "identity":
      return {
        ...none,
        startedVia: starter.via,
        startedByIdentityId: starter.identityId,
        startedByAuthKeyId: starter.authKeyId,
      };
    case "key":
      return {
        ...none,
        startedVia: starter.via,
        startedByUserId: starter.userId,
        startedByKeyId: starter.keyId,
      };
    default:
      return {
        ...none,
        startedVia: starter.via,
        startedByUserId: starter.userId,
      };
  }
};

/** A new session's row, and the only copy of its token. */
export interface NewSession {
  id: string;
  name: string;
  vaultId: string;
  /** The id inside the token. Safe to log. */
  tokenId: string;
  expiresAt: Date | null;
  token: string;
  serviceCount: number;
}

/**
 * Makes a session, its token and its access rows inside the caller's
 * transaction. The caller has checked that the starter can use the vault
 * and has resolved its services against it. The caller writes the audit row.
 *
 * Refuses a vault that is not in the organization (`NOT_FOUND`) or has no
 * access record (`CONFLICT`: a session there would reach nothing). The
 * plan's limit on live sessions is asked here, under the organization's
 * lock, so two starts cannot both pass it.
 */
export const startAgentSessionInTx = async (
  tx: Prisma.TransactionClient,
  input: NewSessionInput,
  now: Date,
): Promise<NewSession> => {
  const { organizationId, vaultId } = input;
  await assertVaultTakesSessions(tx, organizationId, vaultId);
  await lockSessionLimit(tx, organizationId);
  await getResourceHooks().beforeStartAgentSession(tx, organizationId, now);
  await lockVaultNames(tx, vaultId);
  const name = await pickName(tx, input, now);
  const made = makeCredential("agentSession");
  const starter = starterColumns(input.starter);
  const row = await tx.agentSession.create({
    data: {
      organizationId,
      vaultId,
      name,
      tokenId: made.tokenId,
      secretHash: made.secretHash,
      kind: input.kind ?? null,
      provider: input.provider ?? null,
      runtime: input.runtime ?? null,
      ...starter,
      expiresAt: input.expiresAt,
    },
    select: { id: true, name: true, vaultId: true, expiresAt: true },
  });
  const serviceCount = await addSessionAccessInTx(
    tx,
    { id: row.id, organizationId },
    input.services,
    starter.startedByUserId,
  );
  return {
    ...row,
    tokenId: made.tokenId,
    token: made.token,
    serviceCount,
  };
};

export interface StartSessionInput {
  /** Exactly one of the two. A vault's identity may leave both out: the
   *  session is then on its own vault. */
  vaultId?: string;
  vaultName?: string;
  services: "all" | readonly string[];
  sourceIds?: readonly string[];
  name?: string;
  kind?: string;
  provider?: string;
  runtime?: string;
  end?: SessionEnd;
}

/**
 * The vault a start names, among the vaults the caller can use. By name:
 * any case, and two vaults of one name are a `CONFLICT`. A vault of their
 * own organization that they cannot use is `FORBIDDEN` when named by id,
 * as it is on the vault's own read and on the list with `?vault=`, and
 * `NOT_FOUND` when named by name: a name can be guessed, and the answer
 * must not say that a vault of that name exists. Another organization's
 * vault, and one that does not exist, are `NOT_FOUND` either way.
 */
const startVault = async (
  caller: SessionCaller,
  input: Pick<StartSessionInput, "vaultId" | "vaultName">,
): Promise<string> => {
  if (input.vaultId === undefined && input.vaultName === undefined) {
    // Only a vault's identity has one vault to mean. A vault it names
    // goes on below, and must be its own.
    if (isCallingIdentity(caller) && caller.identity.kind === "vault") {
      await assertVaultAccess(caller, caller.identity.vaultId);
      return caller.identity.vaultId;
    }
    throw new ServiceError(
      "UNPROCESSABLE",
      "Send exactly one of vaultId and vaultName.",
      [
        {
          field: "vaultId",
          issue: "custom",
          message: "Send exactly one of vaultId and vaultName.",
        },
      ],
    );
  }
  const usable = await usableVaultsWhere(caller);
  const vaults = await db.workspace.findMany({
    where: {
      AND: [
        usable,
        { organizationId: caller.organizationId },
        input.vaultId !== undefined
          ? { id: input.vaultId }
          : { name: { equals: input.vaultName ?? "", mode: "insensitive" } },
      ],
    },
    select: { id: true },
    take: 2,
  });
  const [first, second] = vaults;
  if (!first) {
    // None they can use. Is one there, in their organization?
    if (input.vaultId !== undefined) {
      // NOT_FOUND or FORBIDDEN, by the one rule for a vault named by id.
      await assertVaultAccess(caller, input.vaultId);
    }
    // By name there is one answer, whether no vault has the name or one
    // has it that the caller cannot use. An id is random and a name can be
    // guessed: a FORBIDDEN here would tell a member, one name at a time,
    // which vaults their organization has.
    throw new ServiceError("NOT_FOUND", "Vault not found.");
  }
  if (second) {
    throw conflict(
      "vaultName",
      SESSION_ISSUES.vaultNameAmbiguous,
      "More than one vault has this name. Send vaultId.",
    );
  }
  return first.id;
};

/**
 * An identity's start holds its identity and its auth key until the start
 * commits, and reads them again: a delete, a pause or a revoke that
 * crosses this start either came first (it starts nothing) or waits for
 * the commit and then sees the new session. The identity first, then the
 * key: the order a delete takes them in.
 */
const holdStartingIdentity = async (
  tx: Prisma.TransactionClient,
  caller: CallingIdentity,
  now: Date,
): Promise<void> => {
  const { organizationId } = caller;
  const { identityId, authKeyId } = caller.identity;
  await tx.$queryRaw`
    SELECT id FROM identities
     WHERE id = ${identityId} AND organization_id = ${organizationId}
       FOR SHARE`;
  await tx.$queryRaw`
    SELECT id FROM identity_auth_keys
     WHERE id = ${authKeyId} AND organization_id = ${organizationId}
       FOR SHARE`;
  const key = await tx.identityAuthKey.findFirst({
    where: { id: authKeyId, identityId, organizationId },
    select: {
      revokedAt: true,
      expiresAt: true,
      identity: { select: { deletedAt: true, disabledAt: true } },
    },
  });
  // Changed since the call was let in: answered as the route answers the
  // same key now. Revoked, run out or deleted is a dead key. Paused is
  // told only to a key that would work but for the pause.
  if (
    !key ||
    key.revokedAt ||
    key.expiresAt.getTime() <= now.getTime() ||
    key.identity.deletedAt
  ) {
    throw deadAuthKeyError();
  }
  if (key.identity.disabledAt) throw identityPausedError();
};

/**
 * What a new session's row says of its starter, and its end. A person:
 * themselves, and the API key they called with, which caps the end. An
 * identity: itself and its auth key, no person, and no cap. An auth key's
 * end never ends or shortens a session.
 */
const starterOf = async (
  tx: Prisma.TransactionClient,
  caller: SessionCaller,
  wanted: Date | null,
  now: Date,
): Promise<Pick<NewSessionInput, "expiresAt" | "starter">> => {
  if (isCallingIdentity(caller)) {
    await holdStartingIdentity(tx, caller, now);
    const { identityId, authKeyId } = caller.identity;
    return {
      expiresAt: wanted,
      starter: { via: "identity", identityId, authKeyId },
    };
  }
  const { organizationId, userId, keyId } = caller;
  if (keyId) {
    return {
      expiresAt: await capAtKey(tx, organizationId, keyId, wanted, now),
      starter: { via: "key", userId, keyId },
    };
  }
  return { expiresAt: wanted, starter: { via: "dashboard", userId } };
};

/**
 * Starts a session on a vault the caller can use, for the services they
 * chose. The answer's `token` is its only copy.
 */
export const startAgentSession = async (
  caller: SessionCaller,
  input: StartSessionInput,
  now: Date = new Date(),
): Promise<{ session: AgentSessionView; token: string }> => {
  const { organizationId } = caller;
  const wanted = sessionEndOf(input.end, now);
  const vaultId = await startVault(caller, input);
  const made = await withAuditTx(
    async (tx) => {
      const [services, sourceIds] = await Promise.all([
        resolveSessionServices(tx, organizationId, vaultId, input.services),
        resolveSessionSources(
          tx,
          organizationId,
          vaultId,
          input.sourceIds ?? [],
        ),
      ]);
      const started = await starterOf(tx, caller, wanted, now);
      const session = await startAgentSessionInTx(
        tx,
        {
          organizationId,
          vaultId,
          name: input.name,
          kind: input.kind,
          provider: input.provider,
          runtime: input.runtime,
          ...started,
          services: { ...services, sourceIds },
        },
        now,
      );
      return { ...session, via: started.starter.via };
    },
    (session) => ({
      organizationId,
      workspaceId: vaultId,
      ...auditActorOf(caller),
      action: AUDIT_ACTIONS.CREATE,
      resource: AUDIT_RESOURCES.AGENT_SESSION,
      source: AUDIT_SOURCE.API,
      // Ids and names only: never the token.
      metadata: {
        sessionId: session.id,
        name: session.name,
        vaultId,
        tokenId: session.tokenId,
        kind: input.kind ?? null,
        provider: input.provider ?? null,
        runtime: input.runtime ?? null,
        expiresAt: session.expiresAt?.toISOString() ?? null,
        services: input.services === "all" ? "all" : "chosen",
        serviceCount: session.serviceCount,
        via: session.via,
        ...viaOf(caller),
      },
    }),
  );
  return {
    session: await getAgentSession(caller, made.id, now),
    token: made.token,
  };
};

// ── Changing ─────────────────────────────────────────────────────────────

/**
 * The session, held for a change: seen by the caller and still live. Its
 * row is locked until the transaction ends, so an end and a change of one
 * session cannot cross.
 */
const holdLive = async (
  tx: Prisma.TransactionClient,
  caller: SessionCaller,
  id: string,
  now: Date,
): Promise<SessionRow> => {
  await tx.$queryRaw`SELECT id FROM agent_sessions WHERE id = ${id} AND organization_id = ${caller.organizationId} FOR UPDATE`;
  const row = await findVisible(caller, id, tx);
  if (sessionStatus(row, now) !== "live") throw sessionOver();
  return row;
};

/**
 * Renames a live session, moves its end, or both. A name another live
 * session on the vault holds is refused. A key's session never runs past
 * the key.
 */
export const changeAgentSession = async (
  caller: SessionCaller,
  id: string,
  change: { name?: string; end?: SessionEnd },
  now: Date = new Date(),
): Promise<AgentSessionView> => {
  const { organizationId } = caller;
  const wanted =
    change.end === undefined ? undefined : sessionEndOf(change.end, now);
  // Outside the transaction: an unknown id is a 404 before any lock.
  await findVisible(caller, id);
  await withAuditTx(
    async (tx) => {
      const row = await holdLive(tx, caller, id, now);
      const data: Prisma.AgentSessionUpdateManyMutationInput = {};
      if (change.name !== undefined && change.name !== row.name) {
        await lockVaultNames(tx, row.vaultId);
        if (
          await nameTaken(tx, organizationId, row.vaultId, change.name, now, id)
        ) {
          throw nameTakenError(NAME_TAKEN);
        }
        data.name = change.name;
      }
      if (wanted !== undefined) {
        // The key that started it bounds it, whoever moves the end.
        data.expiresAt = row.startedByKeyId
          ? await capAtStartingKey(tx, organizationId, row, wanted)
          : wanted;
      }
      await tx.agentSession.updateMany({
        where: { id, organizationId },
        data,
      });
      return { row, data };
    },
    ({ row, data }) => ({
      organizationId,
      workspaceId: row.vaultId,
      ...auditActorOf(caller),
      action: AUDIT_ACTIONS.UPDATE,
      resource: AUDIT_RESOURCES.AGENT_SESSION,
      source: AUDIT_SOURCE.API,
      metadata: {
        sessionId: id,
        name: typeof data.name === "string" ? data.name : row.name,
        previousName: row.name,
        vaultId: row.vaultId,
        previousExpiresAt: row.expiresAt?.toISOString() ?? null,
        ...(wanted !== undefined
          ? {
              expiresAt:
                data.expiresAt instanceof Date
                  ? data.expiresAt.toISOString()
                  : null,
            }
          : {}),
        ...viaOf(caller),
      },
    }),
  );
  return getAgentSession(caller, id, now);
};

/**
 * The end of a session a key started, moved in to that key's own end. A
 * key that is gone or revoked bounds nothing more: its sessions were ended
 * with it.
 */
const capAtStartingKey = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  row: { startedByKeyId: string | null },
  wanted: Date | null,
): Promise<Date | null> => {
  if (!row.startedByKeyId) return wanted;
  const key = await tx.managingKey.findFirst({
    where: { id: row.startedByKeyId, organizationId },
    select: { expiresAt: true },
  });
  if (!key || key.expiresAt === null) return wanted;
  if (wanted === null || wanted.getTime() > key.expiresAt.getTime()) {
    return key.expiresAt;
  }
  return wanted;
};

/**
 * Ends a session. Its token stops at once: the gateway is told after the
 * commit. A session that is over already is left as it is, and nothing is
 * written: ending twice is fine.
 */
export const endAgentSession = async (
  caller: SessionCaller,
  id: string,
  now: Date = new Date(),
): Promise<void> => {
  const { organizationId } = caller;
  const seen = await findVisible(caller, id);
  // Over already, ended or run out: left as it is. A session that ran
  // out stays `expired` in the record, it does not become `ended`.
  if (sessionStatus(seen, now) !== "live") return;
  await withAuditTx(
    (tx) =>
      endSessionInTx(
        tx,
        { id, organizationId, vaultId: seen.vaultId },
        personOf(caller),
        now,
      ),
    // Only the call that ended it records it: two ends that cross write
    // one row.
    (ended) =>
      ended
        ? {
            organizationId,
            workspaceId: seen.vaultId,
            ...auditActorOf(caller),
            action: AUDIT_ACTIONS.DELETE,
            resource: AUDIT_RESOURCES.AGENT_SESSION,
            source: AUDIT_SOURCE.API,
            metadata: {
              sessionId: id,
              name: seen.name,
              vaultId: seen.vaultId,
              ...viaOf(caller),
            },
          }
        : null,
  );
};

/**
 * Adds one service of the session's vault, or one of its sources, to a
 * live session. An id that is not in that vault is `NOT_FOUND`. One the
 * session has already is left as it is.
 */
export const addAgentSessionService = async (
  caller: SessionCaller,
  id: string,
  serviceId: string,
  now: Date = new Date(),
): Promise<void> => {
  const { organizationId } = caller;
  await findVisible(caller, id);
  await withAuditTx(
    async (tx) => {
      const row = await holdLive(tx, caller, id, now);
      const added = await resolveSessionAddition(
        tx,
        organizationId,
        row.vaultId,
        serviceId,
      );
      const written = await addSessionAccessInTx(
        tx,
        { id, organizationId },
        added,
        personOf(caller),
      );
      return { row, written };
    },
    // One it had already: nothing was added, so nothing is recorded.
    ({ row, written }) =>
      written > 0
        ? {
            organizationId,
            workspaceId: row.vaultId,
            ...auditActorOf(caller),
            action: AUDIT_ACTIONS.UPDATE,
            resource: AUDIT_RESOURCES.AGENT_SESSION,
            source: AUDIT_SOURCE.API,
            metadata: {
              sessionId: id,
              name: row.name,
              vaultId: row.vaultId,
              addedServiceId: serviceId,
              ...viaOf(caller),
            },
          }
        : null,
  );
};

/**
 * Takes one service or source out of a live session. One the session does
 * not have changes nothing, and writes nothing.
 */
export const removeAgentSessionService = async (
  caller: SessionCaller,
  id: string,
  serviceId: string,
  now: Date = new Date(),
): Promise<void> => {
  const { organizationId } = caller;
  const seen = await findVisible(caller, id);
  if (sessionStatus(seen, now) !== "live") throw sessionOver();
  const has = await db.agentSessionAccess.count({
    where: {
      sessionId: id,
      organizationId,
      OR: [
        { secretId: serviceId },
        { appConnectionId: serviceId },
        { externalSourceId: serviceId },
      ],
    },
  });
  if (has === 0) return;
  await withAuditTx(
    async (tx) => {
      const row = await holdLive(tx, caller, id, now);
      const count = await removeSessionAccessInTx(
        tx,
        { id, organizationId },
        serviceId,
      );
      // Another call took it out since the read above: the same answer
      // as that call a moment later, and nothing to record.
      return count === 0 ? null : row;
    },
    (row) =>
      row
        ? {
            organizationId,
            workspaceId: row.vaultId,
            ...auditActorOf(caller),
            action: AUDIT_ACTIONS.UPDATE,
            resource: AUDIT_RESOURCES.AGENT_SESSION,
            source: AUDIT_SOURCE.API,
            metadata: {
              sessionId: id,
              name: row.name,
              vaultId: row.vaultId,
              removedServiceId: serviceId,
              ...viaOf(caller),
            },
          }
        : null,
  );
};

// ── For another service's transaction ────────────────────────────────────

/** A live session, held by `holdLiveSessionInTx` until the transaction ends. */
export interface HeldSession {
  id: string;
  organizationId: string;
  vaultId: string;
  name: string;
  expiresAt: Date | null;
  startedByKeyId: string | null;
}

/**
 * Holds a live session for a change another service makes in its own
 * transaction (the allow of an access request). It asks about no caller:
 * whoever calls it has checked that their person can use the session's
 * vault. The row is locked by its id and its organization, then read
 * again. `NOT_FOUND` when the organization has no such session, `CONFLICT`
 * when it is over.
 */
export const holdLiveSessionInTx = async (
  tx: Prisma.TransactionClient,
  session: { id: string; organizationId: string },
  now: Date,
): Promise<HeldSession> => {
  await tx.$queryRaw`SELECT id FROM agent_sessions WHERE id = ${session.id} AND organization_id = ${session.organizationId} FOR UPDATE`;
  const row = await tx.agentSession.findFirst({
    where: { id: session.id, organizationId: session.organizationId },
    select: {
      id: true,
      organizationId: true,
      vaultId: true,
      name: true,
      expiresAt: true,
      endedAt: true,
      startedByKeyId: true,
    },
  });
  if (!row) throw sessionNotFound();
  if (sessionStatus(row, now) !== "live") throw sessionOver();
  return {
    id: row.id,
    organizationId: row.organizationId,
    vaultId: row.vaultId,
    name: row.name,
    expiresAt: row.expiresAt,
    startedByKeyId: row.startedByKeyId,
  };
};

/**
 * Moves a held session's end forward by `moreSeconds`, never past 90 days
 * from now and never past the end of the key that started it. A session
 * with no end has nothing to extend: `UNPROCESSABLE`. Answers the new end.
 * It writes no audit row: the caller does.
 */
export const extendAgentSessionInTx = async (
  tx: Prisma.TransactionClient,
  held: HeldSession,
  moreSeconds: number,
  now: Date,
): Promise<Date> => {
  if (held.expiresAt === null) {
    throw new ServiceError(
      "UNPROCESSABLE",
      "This agent session has no end date, so there is nothing to extend.",
    );
  }
  const latest = now.getTime() + MAX_SESSION_MS;
  const wanted = new Date(
    Math.min(held.expiresAt.getTime() + moreSeconds * 1000, latest),
  );
  const capped = await capAtStartingKey(tx, held.organizationId, held, wanted);
  // A date was asked for, so the cap answers a date.
  const expiresAt = capped ?? wanted;
  await tx.agentSession.updateMany({
    where: { id: held.id, organizationId: held.organizationId },
    data: { expiresAt },
  });
  return expiresAt;
};

/** How many live sessions an organization has: what a plan's limit counts. */
export const countLiveSessions = (
  client: Prisma.TransactionClient,
  organizationId: string,
  now: Date,
  vaultId?: string,
): Promise<number> =>
  client.agentSession.count({
    where: {
      organizationId,
      ...(vaultId ? { vaultId } : {}),
      ...liveSessionWhere(now),
    },
  });

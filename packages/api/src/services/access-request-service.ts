import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { getApp } from "../apps/registry";
import { dashboardUrl } from "../lib/dashboard-url";
import { isLlmProviderId } from "../llm/registry";
import type { AgentSessionPrincipal } from "./agent-session-auth";
import {
  addSessionAccessInTx,
  resolveSessionServices,
  vaultServicesOfApp,
} from "./agent-session-access";
import {
  extendAgentSessionInTx,
  holdLiveSessionInTx,
  liveSessionWhere,
  sessionStatus,
} from "./agent-session-service";
import type { PersonSessionCaller } from "./agent-session-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
  writeSystemAuditRowOrThrow,
} from "./audit-service";
import { lockServiceRows } from "./access-request-expiry";
import { ServiceError } from "./errors";
import { getServiceLinkHooks } from "../providers/hooks/service-link-hooks";
import type { ServiceLinkClient } from "../providers/hooks/service-link-hooks";
import type { ServiceKind } from "./service-service";
import { sharedServiceUsable } from "./shared-service-usable";
import { assertVaultAccess, usableVaultsWhere } from "./vault-service";
import type { PageSlice } from "./vault-service";

/**
 * Access requests: a live agent session asks a person for one more service
 * of its vault, or for more time, and a person who can use the vault
 * allows or denies. A row of `access_requests`.
 *
 * The session only asks and reads its own. It never answers. An allow and
 * its change to the session are one transaction with the audit row, and
 * the session is checked again inside it: live, in the request's vault and
 * organization. The service an allow adds is found through the session's
 * vault, never through what the request row says alone.
 *
 * A request waits 24 hours. After that, or once its session is over, it
 * reads `expired` whatever is stored, and no answer is taken.
 *
 * `reason` and `wanted` are words an agent wrote: stored and returned as
 * plain strings. The link in `url` is built from the server's own setting
 * and the ids, and from nothing the agent sent.
 */

/** How long a request waits for an answer. */
export const ACCESS_REQUEST_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** How many requests one session may have waiting at a time. */
export const MAX_WAITING_ACCESS_REQUESTS = 10;

/** The longest host name there is. */
const MAX_HOST_LENGTH = 253;

/** The actor of the audit row an ask writes: no person made it. */
export const AGENT_SESSION_SYSTEM_ACTOR = "agent-session";

export type AccessRequestStatus = "pending" | "allowed" | "denied" | "expired";

export interface AccessRequestView {
  id: string;
  vaultId: string;
  sessionId: string;
  sessionName: string;
  kind: "service" | "time";
  /** The service asked for, while the vault still has it. */
  service: {
    id: string;
    name: string;
    kind: ServiceKind;
    app: string | null;
  } | null;
  wanted: string | null;
  moreSeconds: number | null;
  reason: string | null;
  status: AccessRequestStatus;
  url: string;
  createdAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
}

const requestSelect = {
  id: true,
  organizationId: true,
  vaultId: true,
  sessionId: true,
  kind: true,
  secretId: true,
  appConnectionId: true,
  wanted: true,
  moreSeconds: true,
  reason: true,
  status: true,
  createdAt: true,
  expiresAt: true,
  decidedAt: true,
  decidedByUserId: true,
  session: {
    select: { name: true, vaultId: true, endedAt: true, expiresAt: true },
  },
  secret: {
    select: {
      id: true,
      name: true,
      type: true,
      scope: true,
      workspaceId: true,
      organizationId: true,
      deletedAt: true,
      enabled: true,
    },
  },
  appConnection: {
    select: {
      id: true,
      provider: true,
      label: true,
      scope: true,
      workspaceId: true,
      organizationId: true,
      deletedAt: true,
      enabled: true,
      status: true,
    },
  },
} satisfies Prisma.AccessRequestSelect;

type RequestRow = Prisma.AccessRequestGetPayload<{
  select: typeof requestSelect;
}>;

/**
 * The state a request reads as. One that still says `pending` after its
 * 24 hours, or whose session is over, is `expired`: nobody can answer it.
 */
const shownStatus = (row: RequestRow, now: Date): AccessRequestStatus => {
  if (row.status === "allowed" || row.status === "denied") return row.status;
  if (row.status !== "pending") return "expired";
  if (row.expiresAt.getTime() <= now.getTime()) return "expired";
  return sessionStatus(row.session, now) === "live" ? "pending" : "expired";
};

/** The scope of a service that belongs to the organization, not a vault. */
const SHARED_SCOPE = "organization";

/**
 * The organization's services that are shared with a vault now, as
 * `<vault>:<service id>`.
 */
type SharedNow = ReadonlySet<string>;

const sharedKey = (vaultId: string, serviceId: string) =>
  `${vaultId}:${serviceId}`;

/**
 * Which of the organization's services these rows name are still shared
 * with the row's own vault. The build answers for every vault of the page
 * at once (`linkedServiceIdsOfVaults`), in a number of reads that does not
 * grow with the vaults: a row that names a vault's own service asks
 * nothing.
 */
const sharedNowFor = async (
  rows: RequestRow[],
  client: ServiceLinkClient = db,
): Promise<SharedNow> => {
  // By organization: a page is one organization's, and the hook is asked
  // inside one.
  const vaultsOf = new Map<string, Set<string>>();
  for (const row of rows) {
    if (
      row.secret?.scope === SHARED_SCOPE ||
      row.appConnection?.scope === SHARED_SCOPE
    ) {
      const vaults = vaultsOf.get(row.organizationId) ?? new Set<string>();
      vaults.add(row.vaultId);
      vaultsOf.set(row.organizationId, vaults);
    }
  }
  const shared = new Set<string>();
  const hooks = getServiceLinkHooks();
  for (const [organizationId, vaults] of vaultsOf) {
    const linked = await hooks.linkedServiceIdsOfVaults(client, {
      organizationId,
      vaultIds: [...vaults],
    });
    for (const [vaultId, ids] of linked) {
      for (const id of [...ids.secretIds, ...ids.connectionIds]) {
        shared.add(sharedKey(vaultId, id));
      }
    }
  }
  return shared;
};

/**
 * Whether a service the row names is still one the vault can show: its
 * own and not deleted, or the organization's, usable, and still shared
 * with this vault. A shared service the vault lost is not its to name.
 */
const stillOfVault = (
  row: RequestRow,
  service: {
    id: string;
    scope: string;
    workspaceId: string | null;
    organizationId: string | null;
    deletedAt: Date | null;
    enabled: boolean;
    status?: string;
  },
  shared: SharedNow,
): boolean => {
  if (service.deletedAt) return false;
  if (service.scope !== SHARED_SCOPE) {
    return service.workspaceId === row.vaultId;
  }
  return (
    service.organizationId === row.organizationId &&
    sharedServiceUsable(service) &&
    shared.has(sharedKey(row.vaultId, service.id))
  );
};

const serviceOf = (
  row: RequestRow,
  shared: SharedNow,
): AccessRequestView["service"] => {
  if (row.secret && stillOfVault(row, row.secret, shared)) {
    const llm = isLlmProviderId(row.secret.type);
    return {
      id: row.secret.id,
      name: row.secret.name,
      kind: llm ? "llm_key" : "api_key",
      app: llm ? row.secret.type : null,
    };
  }
  if (row.appConnection && stillOfVault(row, row.appConnection, shared)) {
    const { id, provider, label } = row.appConnection;
    return {
      id,
      name: label ?? getApp(provider)?.name ?? provider,
      kind: "app",
      app: provider,
    };
  }
  return null;
};

const toView = (
  row: RequestRow,
  now: Date,
  shared: SharedNow,
): AccessRequestView => ({
  id: row.id,
  vaultId: row.vaultId,
  sessionId: row.sessionId,
  sessionName: row.session.name,
  kind: row.kind === "time" ? "time" : "service",
  service: serviceOf(row, shared),
  wanted: row.wanted,
  moreSeconds: row.moreSeconds,
  reason: row.reason,
  status: shownStatus(row, now),
  // The server's own address and two ids. Nothing the agent sent.
  url: dashboardUrl(
    `/v/${encodeURIComponent(row.vaultId)}?request=${encodeURIComponent(row.id)}`,
  ),
  createdAt: row.createdAt,
  expiresAt: row.expiresAt,
  decidedAt: row.decidedAt,
});

const requestNotFound = () =>
  new ServiceError("NOT_FOUND", "Access request not found.");

/** The `where` of a request that still waits: stored, in time, session live. */
const waitingWhere = (now: Date): Prisma.AccessRequestWhereInput => ({
  status: "pending",
  expiresAt: { gt: now },
  session: liveSessionWhere(now),
});

// ── Asking (the session) ─────────────────────────────────────────────────

export interface AskAccessInput {
  /** A service's id, an app's id or a host. Set, or `moreSeconds` is. */
  service?: string;
  moreSeconds?: number;
  reason?: string;
}

export type AskAccessResult =
  /** `created` false: the same thing was waiting already, and this is it. */
  | { kind: "asked"; request: AccessRequestView; created: boolean }
  | { kind: "too_many"; retryAfterSeconds: number };

/** What a request asks for, as its row holds it. */
interface Asked {
  kind: "service" | "time";
  secretId: string | null;
  appConnectionId: string | null;
  wanted: string | null;
  moreSeconds: number | null;
}

const HOST_SHAPE =
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

const alreadyHave = () =>
  new ServiceError("CONFLICT", "This agent session already has that service.");

/** One advisory lock per session, so two asks are taken in turn. */
const lockAsks = (tx: Prisma.TransactionClient, sessionId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`access-request:${sessionId}`}))`;

/** The ids among `ids` that the session lists already. */
const listedBy = async (
  tx: Prisma.TransactionClient,
  session: AgentSessionPrincipal,
  ids: readonly string[],
): Promise<Set<string>> => {
  const rows = await tx.agentSessionAccess.findMany({
    where: {
      sessionId: session.sessionId,
      organizationId: session.organizationId,
      OR: [
        { secretId: { in: [...ids] } },
        { appConnectionId: { in: [...ids] } },
      ],
    },
    select: { secretId: true, appConnectionId: true },
  });
  return new Set(
    rows
      .flatMap((row) => [row.secretId, row.appConnectionId])
      .filter((id): id is string => id !== null),
  );
};

/**
 * What the session named, read in this order: the id of a service its
 * vault has now, an app's id, a host. An app the vault has exactly one
 * service of that the session lacks names that service. Anything else of
 * an app or a host is kept as words (`wanted`): a person adds it, or picks
 * which one, when they answer.
 */
const askedService = async (
  tx: Prisma.TransactionClient,
  session: AgentSessionPrincipal,
  named: string,
): Promise<Asked> => {
  const { organizationId, vaultId } = session;
  const base = { kind: "service", moreSeconds: null } as const;
  const one = (found: { secretIds: string[]; connectionIds: string[] }) => ({
    ...base,
    secretId: found.secretIds[0] ?? null,
    appConnectionId: found.connectionIds[0] ?? null,
    wanted: null,
  });
  try {
    const found = await resolveSessionServices(tx, organizationId, vaultId, [
      named,
    ]);
    if ((await listedBy(tx, session, [named])).size > 0) throw alreadyHave();
    return one(found);
  } catch (err) {
    if (!(err instanceof ServiceError) || err.code !== "NOT_FOUND") throw err;
  }
  const word = named.toLowerCase();
  if (getApp(word) || isLlmProviderId(word)) {
    const found = await vaultServicesOfApp(tx, organizationId, vaultId, word);
    const ofApp = [...found.secretIds, ...found.connectionIds];
    const listed = await listedBy(tx, session, ofApp);
    const lacking = ofApp.filter((id) => !listed.has(id));
    if (ofApp.length > 0 && lacking.length === 0) throw alreadyHave();
    const [only] = lacking;
    if (lacking.length === 1 && only !== undefined) {
      return one({
        secretIds: found.secretIds.filter((id) => id === only),
        connectionIds: found.connectionIds.filter((id) => id === only),
      });
    }
    return { ...base, secretId: null, appConnectionId: null, wanted: word };
  }
  if (word.length <= MAX_HOST_LENGTH && HOST_SHAPE.test(word)) {
    return { ...base, secretId: null, appConnectionId: null, wanted: word };
  }
  throw new ServiceError(
    "UNPROCESSABLE",
    "Name a service of your vault by its id, an app (github) or a host (api.example.com).",
  );
};

/**
 * A session asks for one more service or for more time. The same thing
 * asked again while the first still waits answers the first. A session
 * with ten requests waiting is told to wait.
 */
export const askForAccess = async (
  session: AgentSessionPrincipal,
  input: AskAccessInput,
  now: Date = new Date(),
): Promise<AskAccessResult> => {
  const { sessionId, organizationId, vaultId } = session;
  const outcome = await db.$transaction(
    async (
      tx,
    ): Promise<
      | { kind: "asked"; id: string; created: boolean }
      | { kind: "too_many"; retryAfterSeconds: number }
    > => {
      await lockAsks(tx, sessionId);
      // The token was checked a moment ago. Asked again here, with the
      // vault and the organization, so an ask never lands on a session
      // that ended in between.
      const live = await tx.agentSession.findFirst({
        where: {
          id: sessionId,
          organizationId,
          vaultId,
          ...liveSessionWhere(now),
        },
        select: {
          name: true,
          expiresAt: true,
          startedByUserId: true,
          startedByIdentityId: true,
        },
      });
      if (!live) {
        throw new ServiceError(
          "CONFLICT",
          "This agent session is over. Start a new one.",
        );
      }
      let asked: Asked;
      if (input.moreSeconds !== undefined) {
        if (live.expiresAt === null) {
          throw new ServiceError(
            "UNPROCESSABLE",
            "This agent session has no end date, so there is nothing to extend.",
          );
        }
        asked = {
          kind: "time",
          secretId: null,
          appConnectionId: null,
          wanted: null,
          moreSeconds: input.moreSeconds,
        };
      } else {
        // The service named is held, then read again: a write that takes
        // it out of the vault closes the requests that wait for it, and
        // an ask in between its read and its insert would be missed
        // (`lockServiceRows`). Read again, it answers as an ask sent
        // after that write would.
        const held = new Set<string>();
        for (;;) {
          asked = await askedService(tx, session, input.service ?? "");
          const id = asked.secretId ?? asked.appConnectionId;
          if (id === null || held.has(id)) break;
          await lockServiceRows(
            tx,
            asked.secretId === null ? "connection" : "secret",
            [id],
            "ask",
          );
          held.add(id);
        }
      }
      const waiting = await tx.accessRequest.findMany({
        where: { sessionId, organizationId, ...waitingWhere(now) },
        orderBy: [{ expiresAt: "asc" }],
        select: {
          id: true,
          kind: true,
          secretId: true,
          appConnectionId: true,
          wanted: true,
          moreSeconds: true,
          expiresAt: true,
        },
      });
      const same = waiting.find(
        (row) =>
          row.kind === asked.kind &&
          row.secretId === asked.secretId &&
          row.appConnectionId === asked.appConnectionId &&
          row.wanted === asked.wanted &&
          row.moreSeconds === asked.moreSeconds,
      );
      if (same) return { kind: "asked", id: same.id, created: false };
      const [soonest] = waiting;
      if (waiting.length >= MAX_WAITING_ACCESS_REQUESTS && soonest) {
        return {
          kind: "too_many",
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((soonest.expiresAt.getTime() - now.getTime()) / 1000),
          ),
        };
      }
      const made = await tx.accessRequest.create({
        data: {
          organizationId,
          vaultId,
          sessionId,
          ...asked,
          reason: input.reason ?? null,
          expiresAt: new Date(now.getTime() + ACCESS_REQUEST_LIFETIME_MS),
          createdAt: now,
        },
        select: { id: true },
      });
      // No person asked: the row is the session's, and names no person.
      await writeSystemAuditRowOrThrow(
        tx,
        {
          organizationId,
          workspaceId: vaultId,
          action: AUDIT_ACTIONS.CREATE,
          resource: AUDIT_RESOURCES.ACCESS_REQUEST,
          status: "success",
          source: AUDIT_SOURCE.API,
          metadata: {
            requestId: made.id,
            sessionId,
            sessionName: live.name,
            startedByUserId: live.startedByUserId,
            startedByIdentityId: live.startedByIdentityId,
            vaultId,
            kind: asked.kind,
            serviceId: asked.secretId ?? asked.appConnectionId,
            wanted: asked.wanted,
            moreSeconds: asked.moreSeconds,
          },
        },
        AGENT_SESSION_SYSTEM_ACTOR,
      );
      return { kind: "asked", id: made.id, created: true };
    },
  );
  if (outcome.kind === "too_many") return outcome;
  return {
    kind: "asked",
    request: await getOwnAccessRequest(session, outcome.id, now),
    created: outcome.created,
  };
};

/** One of the session's own requests. Any other is `NOT_FOUND`. */
export const getOwnAccessRequest = async (
  session: AgentSessionPrincipal,
  id: string,
  now: Date = new Date(),
): Promise<AccessRequestView> => {
  const row = await db.accessRequest.findFirst({
    where: {
      id,
      sessionId: session.sessionId,
      organizationId: session.organizationId,
      vaultId: session.vaultId,
    },
    select: requestSelect,
  });
  if (!row) throw requestNotFound();
  return toView(row, now, await sharedNowFor([row]));
};

// ── Reading and answering (a person) ─────────────────────────────────────

/**
 * The `where` of the requests a person can see: of a session on a vault
 * they can use, in their organization. Named in the query itself, so a
 * request of another organization or of a vault they cannot use is not
 * found, the same as one that does not exist.
 */
const visibleRequestsWhere = async (
  caller: PersonSessionCaller,
): Promise<Prisma.AccessRequestWhereInput> => ({
  organizationId: caller.organizationId,
  session: {
    organizationId: caller.organizationId,
    vault: {
      AND: [
        await usableVaultsWhere(caller),
        { organizationId: caller.organizationId },
      ],
    },
  },
});

const findVisible = async (
  caller: PersonSessionCaller,
  id: string,
  client: Prisma.TransactionClient = db,
): Promise<RequestRow> => {
  const row = await client.accessRequest.findFirst({
    where: { AND: [{ id }, await visibleRequestsWhere(caller)] },
    select: requestSelect,
  });
  if (!row) throw requestNotFound();
  return row;
};

export const getAccessRequest = async (
  caller: PersonSessionCaller,
  id: string,
  now: Date = new Date(),
): Promise<AccessRequestView> => {
  const row = await findVisible(caller, id);
  return toView(row, now, await sharedNowFor([row]));
};

/** The stored rows that read as `status` at `now`. */
const statusWhere = (
  status: AccessRequestStatus,
  now: Date,
): Prisma.AccessRequestWhereInput => {
  if (status === "pending") return waitingWhere(now);
  if (status === "expired") {
    return {
      NOT: [{ status: { in: ["allowed", "denied"] } }, waitingWhere(now)],
    };
  }
  return { status };
};

export interface AccessRequestFilters {
  vaultId?: string;
  sessionId?: string;
  status?: AccessRequestStatus;
}

/** What sessions asked for on the vaults the caller can use. */
export const listAccessRequests = async (
  caller: PersonSessionCaller,
  filters: AccessRequestFilters,
  page: PageSlice<Prisma.AccessRequestWhereInput>,
  now: Date = new Date(),
): Promise<AccessRequestView[]> => {
  // As every list with ?vault= answers: a vault of another organization is
  // not found, and one of yours that you cannot use is refused.
  if (filters.vaultId) await assertVaultAccess(caller, filters.vaultId);
  const rows = await db.accessRequest.findMany({
    where: {
      AND: [
        page.where,
        await visibleRequestsWhere(caller),
        filters.vaultId ? { vaultId: filters.vaultId } : {},
        filters.sessionId ? { sessionId: filters.sessionId } : {},
        filters.status ? statusWhere(filters.status, now) : {},
      ],
    },
    orderBy: page.orderBy,
    take: page.take,
    select: requestSelect,
  });
  const shared = await sharedNowFor(rows);
  return rows.map((row) => toView(row, now, shared));
};

/** How many requests wait on the vaults the caller can use. */
export const countWaitingAccessRequests = async (
  caller: PersonSessionCaller,
  now: Date = new Date(),
): Promise<number> =>
  db.accessRequest.count({
    where: { AND: [await visibleRequestsWhere(caller), waitingWhere(now)] },
  });

export interface AccessAnswer {
  decision: "allow" | "deny";
  /** For an allow of a request that named what the vault lacked. */
  serviceId?: string;
}

/** Thrown inside the answer's transaction: the request can wait no more. */
class RequestOver extends Error {}

/** Thrown inside it: this person already gave this very answer. */
class SameAnswerAgain extends Error {}

/**
 * Whether a decided request already holds exactly this answer from this
 * person: the decision, and for an allow that named a service, that
 * service. Then the call is the first one sent again (its answer was lost
 * on the way), and it reads the request as it is: nothing is decided twice.
 */
const isSameAnswerAgain = (
  row: RequestRow,
  caller: PersonSessionCaller,
  answer: AccessAnswer,
): boolean => {
  const stored = answer.decision === "allow" ? "allowed" : "denied";
  if (row.status !== stored) return false;
  if (row.decidedByUserId !== caller.userId) return false;
  if (answer.serviceId === undefined) return true;
  return (
    stored === "allowed" &&
    (row.secretId ?? row.appConnectionId) === answer.serviceId
  );
};

const notPending = () =>
  new ServiceError("CONFLICT", "This access request is not pending any more.");

/**
 * Allows or denies a request, once. An allow changes the session in the
 * same transaction: it adds the service, or moves the end forward. The
 * request row is locked first, so two answers that arrive together decide
 * it once, and the second is `CONFLICT`. Unless the second is the first
 * one again, the same decision by the same person: that one reads the
 * request as it is, and changes and audits nothing.
 *
 * A request whose time is over or whose session is over is `CONFLICT`,
 * nothing changes, and the row is stored as expired.
 */
export const answerAccessRequest = async (
  caller: PersonSessionCaller,
  id: string,
  answer: AccessAnswer,
  now: Date = new Date(),
): Promise<AccessRequestView> => {
  const { organizationId } = caller;
  // Outside the transaction: an unknown id is a 404 before any lock.
  const seen = await findVisible(caller, id);
  if (isSameAnswerAgain(seen, caller, answer)) {
    return getAccessRequest(caller, id, now);
  }
  try {
    await withAuditTx(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM access_requests WHERE id = ${id} AND organization_id = ${organizationId} FOR UPDATE`;
        // Read again under the lock, with the caller's fence.
        const row = await findVisible(caller, id, tx);
        if (isSameAnswerAgain(row, caller, answer)) throw new SameAnswerAgain();
        if (row.status !== "pending") throw notPending();
        if (shownStatus(row, now) !== "pending") throw new RequestOver();
        const decided = {
          status: answer.decision === "allow" ? "allowed" : "denied",
          decidedByUserId: caller.userId,
          decidedAt: now,
        };
        if (answer.decision === "deny") {
          if (answer.serviceId !== undefined) throw serviceIdNotTaken();
          await tx.accessRequest.updateMany({
            where: { id, organizationId, status: "pending" },
            data: decided,
          });
          return { row, serviceId: null, expiresAt: null };
        }
        // The session itself, locked and live, in the caller's
        // organization. The request's own columns are not trusted for it.
        const held = await holdLiveSessionInTx(
          tx,
          { id: row.sessionId, organizationId },
          now,
        ).catch((err: unknown) => {
          if (err instanceof ServiceError && err.code === "CONFLICT") {
            throw new RequestOver();
          }
          throw err;
        });
        if (held.vaultId !== row.vaultId) throw requestNotFound();
        if (row.kind === "time") {
          if (answer.serviceId !== undefined) throw serviceIdNotTaken();
          const expiresAt = await extendAgentSessionInTx(
            tx,
            held,
            row.moreSeconds ?? 0,
            now,
          );
          await tx.accessRequest.updateMany({
            where: { id, organizationId, status: "pending" },
            data: decided,
          });
          return { row, serviceId: null, expiresAt };
        }
        const named = row.secretId ?? row.appConnectionId;
        if (named !== null && answer.serviceId !== undefined) {
          throw serviceIdNotTaken();
        }
        const serviceId = named ?? answer.serviceId;
        if (serviceId === undefined) {
          throw new ServiceError(
            "UNPROCESSABLE",
            "This request names no service of the vault. Send serviceId: the service you added for it.",
            [
              {
                field: "serviceId",
                issue: "required",
                message: "Send the id of a service of this vault.",
              },
            ],
          );
        }
        // Found through the session's vault and organization: an id of
        // another vault or organization is not found, and adds nothing.
        const grant = await resolveSessionServices(
          tx,
          organizationId,
          held.vaultId,
          [serviceId],
        );
        await addSessionAccessInTx(
          tx,
          held,
          { ...grant, sourceIds: [] },
          caller.userId,
        );
        await tx.accessRequest.updateMany({
          where: { id, organizationId, status: "pending" },
          data: {
            ...decided,
            secretId: grant.secretIds[0] ?? null,
            appConnectionId: grant.connectionIds[0] ?? null,
          },
        });
        return { row, serviceId, expiresAt: null };
      },
      ({ row, serviceId, expiresAt }) => ({
        organizationId,
        workspaceId: row.vaultId,
        userId: caller.userId,
        userEmail: caller.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.ACCESS_REQUEST,
        source: AUDIT_SOURCE.API,
        metadata: {
          requestId: id,
          decision: answer.decision,
          sessionId: row.sessionId,
          sessionName: row.session.name,
          vaultId: row.vaultId,
          kind: row.kind,
          serviceId,
          wanted: row.wanted,
          moreSeconds: row.moreSeconds,
          expiresAt: expiresAt?.toISOString() ?? null,
          viaKeyId: caller.keyId ?? null,
        },
      }),
    );
  } catch (err) {
    // Decided by this same answer while this one waited for the lock.
    if (err instanceof SameAnswerAgain)
      return getAccessRequest(caller, id, now);
    if (!(err instanceof RequestOver)) throw err;
    // The transaction rolled back. The request closes on its own.
    await db.accessRequest.updateMany({
      where: { id, organizationId, status: "pending" },
      data: { status: "expired" },
    });
    throw new ServiceError(
      "CONFLICT",
      "This access request can no longer be answered: its time is over, or its agent session is.",
    );
  }
  return getAccessRequest(caller, id, now);
};

const serviceIdNotTaken = () =>
  new ServiceError(
    "UNPROCESSABLE",
    "serviceId is taken only when allowing a request that names no service of the vault.",
    [
      {
        field: "serviceId",
        issue: "not_taken",
        message: "Leave serviceId out.",
      },
    ],
  );

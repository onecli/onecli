import { db, Prisma } from "@onecli/db";
import { getApp } from "../apps/registry";
import { getUsageExtraCounts } from "../providers/hooks/usage-extra-counts";
import { serviceNamesIn, sharedServiceIdsOfVaults } from "./service-service";
import { escapeLike } from "../lib/like-escape";
import { shownPerson } from "../lib/person-name";
import { sessionNamesIn } from "./agent-session-live";
import {
  sessionLabelsIn,
  type SessionStarterView,
} from "./agent-session-service";
import { activeMembershipWhere } from "./organization-service";
import {
  assertVaultAccess,
  usableVaultsWhere,
  type PageSlice,
  type VaultCaller,
} from "./vault-service";

/**
 * The gateway's request log, read by the vaults a caller can use.
 *
 * A log row names its vault and nothing else about who owns it: it has no
 * organization of its own. So the fence is the vault id. The ids of the
 * vaults the caller can use are read first, with the same predicate the
 * vault list uses, and every log query here carries them in its `where`.
 * No row is read and then dropped.
 *
 * A row holds what the request was (method, host, path without its query
 * string, status) and ids. It never held a header, a body or a credential.
 * Of `extra_data`, exactly three keys are read: `decision` and
 * `approval_reason`, to say how a held call ended (`approvalOf`), and
 * `approved_by`, to name the person who answered it (`answererIdOf`). The
 * rule names, the approval's id and every other key are not read here.
 */

/** What the policy did with a request, as the log's column states it. */
export const ACTIVITY_RESULTS = [
  "allowed",
  "blocked",
  "approval",
  "rate_limited",
] as const;
export type ActivityResult = (typeof ACTIVITY_RESULTS)[number];

const isResult = (value: string | null): value is ActivityResult =>
  ACTIVITY_RESULTS.some((result) => result === value);

/** A row's result. `null` for a row written before the column existed. */
export const resultOf = (decision: string | null): ActivityResult | null =>
  isResult(decision) ? decision : null;

/** How a call held for a person ended. */
export const APPROVAL_OUTCOMES = [
  "approved",
  "denied",
  "expired",
  "cancelled",
] as const;
export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];

/**
 * How a held call ended, from the row's result and two keys of its
 * `extra_data`, as the gateway's telemetry writes them: `decision` is
 * `approval_approved`, or `approval_denied` with an `approval_reason` of
 * `denied` (a person said no) or `timed out` (nobody answered), or
 * `approval_cancelled` (the call's agent cancelled it, replaced it, or
 * closed the connection of a held call while it waited). `null` for a row
 * that was not held, one still waiting (`approval_pending`), an older row
 * with no `extra_data`, and any other word: nothing is guessed.
 */
const approvalOf = (
  result: ActivityResult | null,
  extraData: Prisma.JsonValue,
): ApprovalOutcome | null => {
  if (
    result !== "approval" ||
    typeof extraData !== "object" ||
    extraData === null ||
    Array.isArray(extraData)
  )
    return null;
  const { decision, approval_reason: reason } = extraData;
  if (decision === "approval_approved") return "approved";
  if (decision === "approval_cancelled") return "cancelled";
  if (decision !== "approval_denied") return null;
  if (reason === "denied") return "denied";
  if (reason === "timed out") return "expired";
  return null;
};

/**
 * The user id of who approved or denied a held call. The gateway writes it
 * as `approved_by` on both. A decision made with an API key holds the key's
 * owner. `null` when no person's answer ended the call, and on a row that
 * does not hold one.
 */
const answererIdOf = (
  approval: ApprovalOutcome | null,
  extraData: Prisma.JsonValue,
): string | null => {
  if (
    (approval !== "approved" && approval !== "denied") ||
    typeof extraData !== "object" ||
    extraData === null ||
    Array.isArray(extraData)
  )
    return null;
  const { approved_by: userId } = extraData;
  return typeof userId === "string" && userId !== "" ? userId : null;
};

/** Who answered a held call. */
export interface AnswererView {
  /** Their name, else their email. `null`: they were removed from the
   *  organization, or their account is gone. */
  person: string | null;
  /** They are not an active member of the organization now. */
  left: boolean;
}

const GONE: AnswererView = { person: null, left: true };

/**
 * The people with these ids who have a membership in this organization, by
 * user id: one read for the whole page. An id with none has no entry, so a
 * person of another organization is never named.
 */
const answerersIn = async (
  organizationId: string,
  userIds: readonly (string | null)[],
): Promise<Map<string, AnswererView>> => {
  const ids = [...new Set(userIds.filter((id) => id !== null))];
  if (ids.length === 0) return new Map();
  const users = await db.user.findMany({
    where: {
      id: { in: ids },
      organizationMemberships: { some: { organizationId } },
    },
    select: {
      id: true,
      name: true,
      email: true,
      organizationMemberships: {
        where: { organizationId, ...activeMembershipWhere },
        select: { userId: true },
      },
    },
  });
  return new Map(
    users.map((user) => [
      user.id,
      {
        person: shownPerson(user),
        left: user.organizationMemberships.length === 0,
      },
    ]),
  );
};

export interface ActivityFilters {
  vaultId?: string;
  sessionId?: string;
  result?: ActivityResult;
  /** Both ends inclusive. */
  from?: Date;
  to?: Date;
  /** Words to find, any case: in a request's host or path, or in the name
   *  of the session that made it. */
  q?: string;
}

/** The longest search the log takes. */
export const ACTIVITY_SEARCH_MAX = 100;

/**
 * The most sessions a search matches by name. A search that names more
 * than these still finds every request by its host and path: only the
 * requests of the sessions past this many, oldest first, are missed.
 */
const ACTIVITY_SEARCH_SESSIONS = 200;

export interface ActivityView {
  id: string;
  createdAt: Date;
  vaultId: string;
  sessionId: string;
  /** `null` when the session is gone. */
  sessionName: string | null;
  /** Who started the session. `null` when the session is gone. */
  sessionStartedBy: SessionStarterView | null;
  method: string;
  host: string;
  path: string;
  provider: string;
  status: number;
  latencyMs: number;
  result: ActivityResult | null;
  /** How a held call ended. `null`: not held, still waiting, or not known. */
  approval: ApprovalOutcome | null;
  /** Who approved or denied it. `null`: nobody did, or it is not known. */
  answeredBy: AnswererView | null;
  serviceIds: string[];
  /** The names of the row's services the caller can use now, in `serviceIds`
   *  order. A service they cannot use, or a deleted one, is left out. */
  services: { id: string; name: string }[];
}

/**
 * The ids of the vaults whose log the caller may read: the one named, after
 * the same check as reading that vault (`NOT_FOUND` outside the caller's
 * organization, `FORBIDDEN` when they cannot use it), else every vault they
 * can use.
 */
export const readableVaultIds = async (
  caller: VaultCaller,
  vaultId: string | undefined,
): Promise<string[]> => {
  if (vaultId) {
    await assertVaultAccess(caller, vaultId);
    return [vaultId];
  }
  const vaults = await db.workspace.findMany({
    where: await usableVaultsWhere(caller),
    select: { id: true },
  });
  return vaults.map((vault) => vault.id);
};

/**
 * The sessions on these vaults whose name holds `q`, any case, newest
 * first: a search finds their requests. `q` is escaped (`escapeLike`), so
 * it is read as text, never as a pattern.
 */
const sessionsNamed = async (
  organizationId: string,
  vaultIds: readonly string[],
  q: string,
): Promise<string[]> => {
  const rows = await db.agentSession.findMany({
    where: {
      organizationId,
      vaultId: { in: [...vaultIds] },
      name: { contains: escapeLike(q), mode: "insensitive" },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: ACTIVITY_SEARCH_SESSIONS,
    select: { id: true },
  });
  return rows.map((row) => row.id);
};

/**
 * The log `where` for these vaults and filters. The vault ids come first
 * and every other filter narrows inside them: another vault's agent id
 * matches nothing. `namedSessions` are the sessions a search matched by
 * name (`sessionsNamed`): they widen the search, inside the same vaults.
 */
export const activityWhere = (
  vaultIds: readonly string[],
  filters: Omit<ActivityFilters, "vaultId">,
  namedSessions: readonly string[] = [],
): Prisma.RequestLogWhereInput => ({
  workspaceId: { in: [...vaultIds] },
  ...(filters.sessionId ? { agentSessionId: filters.sessionId } : {}),
  ...(filters.result ? { decision: filters.result } : {}),
  ...(filters.q
    ? {
        OR: [
          {
            host: {
              contains: escapeLike(filters.q),
              mode: "insensitive" as const,
            },
          },
          {
            path: {
              contains: escapeLike(filters.q),
              mode: "insensitive" as const,
            },
          },
          ...(namedSessions.length > 0
            ? [{ agentSessionId: { in: [...namedSessions] } }]
            : []),
        ],
      }
    : {}),
  ...(filters.from || filters.to
    ? {
        createdAt: {
          ...(filters.from ? { gte: filters.from } : {}),
          ...(filters.to ? { lte: filters.to } : {}),
        },
      }
    : {}),
});

const activitySelect = {
  id: true,
  createdAt: true,
  workspaceId: true,
  agentSessionId: true,
  method: true,
  host: true,
  path: true,
  provider: true,
  status: true,
  latencyMs: true,
  decision: true,
  serviceIds: true,
  // Read only by `approvalOf` and `answererIdOf`, for three of its keys.
  // Never copied to a view.
  extraData: true,
} satisfies Prisma.RequestLogSelect;

/**
 * One page of the request log, newest first. Asks for one row more than
 * the page, as `pageArgs` sets it, so the caller knows whether more exist.
 */
export const listActivity = async (
  caller: VaultCaller,
  filters: ActivityFilters,
  page: PageSlice<Prisma.RequestLogWhereInput>,
): Promise<ActivityView[]> => {
  const vaultIds = await readableVaultIds(caller, filters.vaultId);
  if (vaultIds.length === 0) return [];
  const namedSessions = filters.q
    ? await sessionsNamed(caller.organizationId, vaultIds, filters.q)
    : [];
  const rows = await db.requestLog.findMany({
    where: {
      AND: [page.where, activityWhere(vaultIds, filters, namedSessions)],
    },
    orderBy: page.orderBy,
    take: page.take,
    select: activitySelect,
  });
  const ended = rows.map((row) => {
    const result = resultOf(row.decision);
    const approval = approvalOf(result, row.extraData);
    const answererId = answererIdOf(approval, row.extraData);
    return { row, result, approval, answererId };
  });
  const [sessions, serviceNames, answerers] = await Promise.all([
    sessionLabelsIn(
      caller.organizationId,
      vaultIds,
      rows.map((row) => row.agentSessionId),
    ),
    serviceNamesIn(
      caller.organizationId,
      vaultIds,
      rows.flatMap((row) => row.serviceIds),
    ),
    answerersIn(
      caller.organizationId,
      ended.map(({ answererId }) => answererId),
    ),
  ]);
  return ended.map(({ row, result, approval, answererId }) => ({
    id: row.id,
    createdAt: row.createdAt,
    vaultId: row.workspaceId,
    sessionId: row.agentSessionId,
    sessionName: sessions.get(row.agentSessionId)?.name ?? null,
    sessionStartedBy: sessions.get(row.agentSessionId)?.startedBy ?? null,
    method: row.method,
    host: row.host,
    path: row.path,
    provider: row.provider,
    status: row.status,
    latencyMs: row.latencyMs,
    result,
    approval,
    answeredBy:
      answererId === null ? null : (answerers.get(answererId) ?? GONE),
    serviceIds: row.serviceIds,
    services: row.serviceIds.flatMap((id) => {
      const name = serviceNames.get(id);
      return name === undefined ? [] : [{ id, name }];
    }),
  }));
};

/** The spans the usage read counts over, in days. */
export const USAGE_DAYS = [4, 14, 30] as const;
export type UsageDays = (typeof USAGE_DAYS)[number];

export interface UsageFilters {
  vaultId?: string;
  sessionId?: string;
}

export interface UsageView {
  days: UsageDays;
  total: number;
  /** One entry per day counted, oldest first, a day with none included. */
  byDay: UsageDay[];
  byVault: { vaultId: string; count: number }[];
  /**
   * The busiest sessions of the span, at most `USAGE_TOP_SESSIONS`, busiest
   * first. `sessionName` is `null` when the session is gone, as on a log row.
   */
  bySession: { sessionId: string; sessionName: string | null; count: number }[];
  byResult: { result: ActivityResult | null; count: number }[];
  /** Today's most used services, at most `USAGE_TOP_SERVICES`. */
  byService: UsageService[];
  /** What the build adds. Empty when it adds nothing. */
  extra: Record<string, number>;
}

/**
 * A day's requests split the way the Overview's chart draws them. Asked
 * first is `approval`. Blocked holds `rate_limited` too. A row with no
 * result (older rows) is in `count` and in none of the three.
 */
export interface UsageDayResults {
  allowed: number;
  approval: number;
  blocked: number;
}

export interface UsageDay {
  date: string;
  count: number;
  byResult: UsageDayResults;
}

export interface UsageService {
  serviceId: string;
  name: string;
  count: number;
}

/** How many services `byService` names. */
export const USAGE_TOP_SERVICES = 5;

/** How many sessions `bySession` names. */
export const USAGE_TOP_SESSIONS = 50;

const emptyDay = (date: string): UsageDay => ({
  date,
  count: 0,
  byResult: { allowed: 0, approval: 0, blocked: 0 },
});

const dayBucket = (
  result: ActivityResult | null,
): keyof UsageDayResults | null => {
  if (result === "allowed" || result === "approval") return result;
  if (result === "blocked" || result === "rate_limited") return "blocked";
  return null;
};

/** `YYYY-MM-DD` to the bound start of that UTC day, as `created_at` holds it. */
const dayStart = (date: string) => `${date}T00:00:00.000`;

/**
 * Today's most used services: each request counts once for every service it
 * used. Only services the caller can use now are named: a live key or app
 * whose vault is one of `vaultIds`, or an organization service shared with
 * one of them. A moved service counts only inside the vault it is in now, and
 * a deleted one drops out.
 */
const topServices = async (
  organizationId: string,
  vaultIds: readonly string[],
  today: string,
  sessionId: string | undefined,
): Promise<UsageService[]> => {
  const vaults = Prisma.join([...vaultIds]);
  const linked = await sharedServiceIdsOfVaults(organizationId, vaultIds);
  // The organization's row, in no vault, and one of the linked ids.
  const sharedIn = (alias: Prisma.Sql, ids: string[]) =>
    ids.length === 0
      ? Prisma.sql`FALSE`
      : Prisma.sql`(${alias}.scope = 'organization' AND ${alias}.vault_id IS NULL
          AND ${alias}.organization_id = ${organizationId}
          AND ${alias}.id IN (${Prisma.join(ids)}))`;
  const rows = await db.$queryRaw<
    {
      service_id: string;
      count: bigint;
      secret_name: string | null;
      app_label: string | null;
      app_provider: string | null;
    }[]
  >(Prisma.sql`
    WITH used AS (
      SELECT unnest(service_ids) AS service_id
      FROM request_logs
      WHERE vault_id IN (${vaults})
        AND created_at >= ${dayStart(today)}::timestamp
        ${sessionId ? Prisma.sql`AND agent_session_id = ${sessionId}` : Prisma.empty}
    ),
    counted AS (
      SELECT service_id, count(*) AS count FROM used GROUP BY service_id
    )
    SELECT c.service_id, c.count,
           s.name AS secret_name, a.label AS app_label, a.provider AS app_provider
    FROM counted c
    LEFT JOIN secrets s
      ON s.id = c.service_id AND s.deleted_at IS NULL
     AND ((s.scope = 'workspace' AND s.vault_id IN (${vaults}))
       OR ${sharedIn(Prisma.raw("s"), linked.secretIds)})
    LEFT JOIN app_connections a
      ON a.id = c.service_id AND a.deleted_at IS NULL
     AND ((a.scope = 'workspace' AND a.vault_id IN (${vaults}))
       OR ${sharedIn(Prisma.raw("a"), linked.connectionIds)})
    WHERE s.id IS NOT NULL OR a.id IS NOT NULL
  `);
  return byCountThenName(
    rows.map((row) => ({
      serviceId: row.service_id,
      count: Number(row.count),
      name:
        row.secret_name ??
        row.app_label ??
        (row.app_provider
          ? (getApp(row.app_provider)?.name ?? row.app_provider)
          : row.service_id),
    })),
    (row) => row.name,
  ).slice(0, USAGE_TOP_SERVICES);
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** The UTC days counted: `days` of them, ending with today. */
export const usageDates = (days: UsageDays, now: Date): string[] => {
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return Array.from({ length: days }, (_, i) =>
    new Date(today - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10),
  );
};

const byCountThenName = <T extends { count: number }>(
  rows: T[],
  name: (row: T) => string,
): T[] =>
  rows.sort(
    (a, b) => b.count - a.count || name(a).localeCompare(name(b), "en"),
  );

/**
 * Counts of the request log over the last `days` days, today included, by
 * day, vault, agent session and result. The same fence as the log read: the ids of
 * the vaults the caller can use are in every query here.
 */
export const readUsage = async (
  caller: VaultCaller,
  days: UsageDays,
  filters: UsageFilters,
  now: Date = new Date(),
): Promise<UsageView> => {
  const dates = usageDates(days, now);
  const since = new Date(`${dates[0]}T00:00:00.000Z`);
  const vaultIds = await readableVaultIds(caller, filters.vaultId);
  if (vaultIds.length === 0) {
    return {
      days,
      total: 0,
      byDay: dates.map(emptyDay),
      byVault: [],
      bySession: [],
      byResult: [],
      byService: [],
      extra: {},
    };
  }
  const where = activityWhere(vaultIds, {
    sessionId: filters.sessionId,
    from: since,
  });
  // The last of `dates`: the same UTC day boundary as `byDay`.
  const today = dates.at(-1) ?? new Date(now).toISOString().slice(0, 10);
  const [perDay, perVault, perSession, perResult, byService, extra] =
    await Promise.all([
      // Prisma cannot group by a day, so this one is SQL. Every value is
      // bound: the vault ids are the fenced ones, never text from the caller.
      // `created_at` holds UTC with no zone, and so does the bound start.
      db.$queryRaw<
        { day: string; decision: string | null; count: bigint }[]
      >(Prisma.sql`
      SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
             decision,
             count(*) AS count
      FROM request_logs
      WHERE vault_id IN (${Prisma.join(vaultIds)})
        AND created_at >= ${since.toISOString().slice(0, 23)}::timestamp
        ${filters.sessionId ? Prisma.sql`AND agent_session_id = ${filters.sessionId}` : Prisma.empty}
      GROUP BY 1, 2
    `),
      db.requestLog.groupBy({
        by: ["workspaceId"],
        where,
        _count: { _all: true },
      }),
      // Cut and ordered in the database. Every `onecli run` and every
      // sandbox is a session, so a busy organization has thousands in a
      // span: the answer holds the busiest, ties by id so it is stable.
      db.requestLog.groupBy({
        by: ["agentSessionId"],
        where,
        orderBy: [
          { _count: { agentSessionId: "desc" } },
          { agentSessionId: "asc" },
        ],
        take: USAGE_TOP_SESSIONS,
        _count: { _all: true },
      }),
      db.requestLog.groupBy({
        by: ["decision"],
        where,
        _count: { _all: true },
      }),
      topServices(caller.organizationId, vaultIds, today, filters.sessionId),
      getUsageExtraCounts()({
        organizationId: caller.organizationId,
        vaultIds,
        sessionId: filters.sessionId,
        since,
      }),
    ]);
  const dayOf = new Map(dates.map((date) => [date, emptyDay(date)]));
  for (const row of perDay) {
    const entry = dayOf.get(row.day);
    if (!entry) continue;
    const count = Number(row.count);
    entry.count += count;
    const bucket = dayBucket(resultOf(row.decision));
    if (bucket) entry.byResult[bucket] += count;
  }
  // A decision the log may hold that is not one of the four counts as null.
  const results = new Map<ActivityResult | null, number>();
  for (const row of perResult) {
    const result = resultOf(row.decision);
    results.set(result, (results.get(result) ?? 0) + row._count._all);
  }
  const byVault = perVault.map((row) => ({
    vaultId: row.workspaceId,
    count: row._count._all,
  }));
  const sessionNameOf = await sessionNamesIn(
    caller.organizationId,
    vaultIds,
    perSession.map((row) => row.agentSessionId),
  );
  return {
    days,
    total: byVault.reduce((sum, row) => sum + row.count, 0),
    byDay: dates.map((date) => dayOf.get(date) ?? emptyDay(date)),
    byVault: byCountThenName(byVault, (row) => row.vaultId),
    // In the database's order: busiest first, ties by id.
    bySession: perSession.map((row) => ({
      sessionId: row.agentSessionId,
      sessionName: sessionNameOf.get(row.agentSessionId) ?? null,
      count: row._count._all,
    })),
    byResult: byCountThenName(
      [...results].map(([result, count]) => ({ result, count })),
      (row) => row.result ?? "",
    ),
    byService,
    extra,
  };
};

import { db, Prisma } from "@onecli/db";
import { getApp } from "../apps/registry";
import { getUsageExtraCounts } from "../providers/hooks/usage-extra-counts";
import { itemNamesIn } from "./item-service";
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
 * string, status) and ids. It never held a header, a body or a credential,
 * and `extra_data` (rule names, who approved) is not read here.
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

export interface ActivityFilters {
  vaultId?: string;
  agentId?: string;
  result?: ActivityResult;
  /** Both ends inclusive. */
  from?: Date;
  to?: Date;
}

export interface ActivityView {
  id: string;
  createdAt: Date;
  vaultId: string;
  agentId: string;
  /** `null` when the agent is gone. */
  agentName: string | null;
  method: string;
  host: string;
  path: string;
  provider: string;
  status: number;
  latencyMs: number;
  result: ActivityResult | null;
  itemIds: string[];
  /** The names of the row's items the caller can use now, in `itemIds`
   *  order. An item they cannot use, or a deleted one, is left out. */
  items: { id: string; name: string }[];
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
 * The log `where` for these vaults and filters. The vault ids come first
 * and every other filter narrows inside them: another vault's agent id
 * matches nothing.
 */
export const activityWhere = (
  vaultIds: readonly string[],
  filters: Omit<ActivityFilters, "vaultId">,
): Prisma.RequestLogWhereInput => ({
  workspaceId: { in: [...vaultIds] },
  ...(filters.agentId ? { agentId: filters.agentId } : {}),
  ...(filters.result ? { decision: filters.result } : {}),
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
  agentId: true,
  method: true,
  host: true,
  path: true,
  provider: true,
  status: true,
  latencyMs: true,
  decision: true,
  itemIds: true,
} satisfies Prisma.RequestLogSelect;

/**
 * The names of the agents the log rows name, read only on the vaults the
 * rows were fenced to. An agent removed since, or one on a vault the
 * caller cannot use, has no name here.
 */
const agentNamesIn = async (
  vaultIds: readonly string[],
  agentIds: Iterable<string>,
): Promise<Map<string, string>> => {
  const ids = [...new Set(agentIds)];
  if (ids.length === 0) return new Map();
  const agents = await db.agent.findMany({
    where: { id: { in: ids }, workspaceId: { in: [...vaultIds] } },
    select: { id: true, name: true },
  });
  return new Map(agents.map((agent) => [agent.id, agent.name]));
};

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
  const rows = await db.requestLog.findMany({
    where: { AND: [page.where, activityWhere(vaultIds, filters)] },
    orderBy: page.orderBy,
    take: page.take,
    select: activitySelect,
  });
  const nameOf = await agentNamesIn(
    vaultIds,
    rows.map((row) => row.agentId),
  );
  const itemNames = await itemNamesIn(
    caller.organizationId,
    vaultIds,
    rows.flatMap((row) => row.itemIds),
  );
  return rows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt,
    vaultId: row.workspaceId,
    agentId: row.agentId,
    agentName: nameOf.get(row.agentId) ?? null,
    method: row.method,
    host: row.host,
    path: row.path,
    provider: row.provider,
    status: row.status,
    latencyMs: row.latencyMs,
    result: resultOf(row.decision),
    itemIds: row.itemIds,
    items: row.itemIds.flatMap((id) => {
      const name = itemNames.get(id);
      return name === undefined ? [] : [{ id, name }];
    }),
  }));
};

/** The spans the usage read counts over, in days. */
export const USAGE_DAYS = [4, 14, 30] as const;
export type UsageDays = (typeof USAGE_DAYS)[number];

export interface UsageFilters {
  vaultId?: string;
  agentId?: string;
}

export interface UsageView {
  days: UsageDays;
  total: number;
  /** One entry per day counted, oldest first, a day with none included. */
  byDay: UsageDay[];
  byVault: { vaultId: string; count: number }[];
  /** `agentName` is `null` when the agent is gone, as on a log row. */
  byAgent: { agentId: string; agentName: string | null; count: number }[];
  byResult: { result: ActivityResult | null; count: number }[];
  /** Today's most used items, at most `USAGE_TOP_ITEMS`. */
  byItem: UsageItem[];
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

export interface UsageItem {
  itemId: string;
  name: string;
  count: number;
}

/** How many items `byItem` names. */
export const USAGE_TOP_ITEMS = 5;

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
 * Today's most used items: each request counts once for every item it
 * used. Only items the caller can use now are named: a live key or app
 * whose vault is one of `vaultIds`. A moved item counts only inside the
 * vault it is in now, and a deleted one drops out.
 */
const topItems = async (
  vaultIds: readonly string[],
  today: string,
  agentId: string | undefined,
): Promise<UsageItem[]> => {
  const vaults = Prisma.join([...vaultIds]);
  const rows = await db.$queryRaw<
    {
      item_id: string;
      count: bigint;
      secret_name: string | null;
      app_label: string | null;
      app_provider: string | null;
    }[]
  >(Prisma.sql`
    WITH used AS (
      SELECT unnest(item_ids) AS item_id
      FROM request_logs
      WHERE vault_id IN (${vaults})
        AND created_at >= ${dayStart(today)}::timestamp
        ${agentId ? Prisma.sql`AND agent_id = ${agentId}` : Prisma.empty}
    ),
    counted AS (
      SELECT item_id, count(*) AS count FROM used GROUP BY item_id
    )
    SELECT c.item_id, c.count,
           s.name AS secret_name, a.label AS app_label, a.provider AS app_provider
    FROM counted c
    LEFT JOIN secrets s
      ON s.id = c.item_id AND s.deleted_at IS NULL AND s.scope = 'workspace'
     AND s.vault_id IN (${vaults})
    LEFT JOIN app_connections a
      ON a.id = c.item_id AND a.deleted_at IS NULL AND a.scope = 'workspace'
     AND a.vault_id IN (${vaults})
    WHERE s.id IS NOT NULL OR a.id IS NOT NULL
  `);
  return byCountThenName(
    rows.map((row) => ({
      itemId: row.item_id,
      count: Number(row.count),
      name:
        row.secret_name ??
        row.app_label ??
        (row.app_provider
          ? (getApp(row.app_provider)?.name ?? row.app_provider)
          : row.item_id),
    })),
    (row) => row.name,
  ).slice(0, USAGE_TOP_ITEMS);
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
 * day, vault, agent and result. The same fence as the log read: the ids of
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
      byAgent: [],
      byResult: [],
      byItem: [],
      extra: {},
    };
  }
  const where = activityWhere(vaultIds, {
    agentId: filters.agentId,
    from: since,
  });
  // The last of `dates`: the same UTC day boundary as `byDay`.
  const today = dates.at(-1) ?? new Date(now).toISOString().slice(0, 10);
  const [perDay, perVault, perAgent, perResult, byItem, extra] =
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
        ${filters.agentId ? Prisma.sql`AND agent_id = ${filters.agentId}` : Prisma.empty}
      GROUP BY 1, 2
    `),
      db.requestLog.groupBy({
        by: ["workspaceId"],
        where,
        _count: { _all: true },
      }),
      db.requestLog.groupBy({ by: ["agentId"], where, _count: { _all: true } }),
      db.requestLog.groupBy({
        by: ["decision"],
        where,
        _count: { _all: true },
      }),
      topItems(vaultIds, today, filters.agentId),
      getUsageExtraCounts()({
        organizationId: caller.organizationId,
        vaultIds,
        agentId: filters.agentId,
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
  const agentNameOf = await agentNamesIn(
    vaultIds,
    perAgent.map((row) => row.agentId),
  );
  return {
    days,
    total: byVault.reduce((sum, row) => sum + row.count, 0),
    byDay: dates.map((date) => dayOf.get(date) ?? emptyDay(date)),
    byVault: byCountThenName(byVault, (row) => row.vaultId),
    byAgent: byCountThenName(
      perAgent.map((row) => ({
        agentId: row.agentId,
        agentName: agentNameOf.get(row.agentId) ?? null,
        count: row._count._all,
      })),
      (row) => row.agentId,
    ),
    byResult: byCountThenName(
      [...results].map(([result, count]) => ({ result, count })),
      (row) => row.result ?? "",
    ),
    byItem,
    extra,
  };
};

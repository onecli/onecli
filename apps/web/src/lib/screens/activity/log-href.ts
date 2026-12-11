import { vaultPath } from "@/lib/navigation";
import { daysBounds, fromOf, type TimeSpan } from "./activity-words";

/**
 * The log's place in the URL: its filters and its page. The same keys on
 * a vault's Activity tab and a session's page, whose other params (`?tab=`)
 * are kept as they are. The vault is in the path, never a param.
 */
export const LOG_PARAMS = [
  "session",
  "result",
  "time",
  "from",
  "to",
  "cursor",
] as const;

export type LogParam = (typeof LOG_PARAMS)[number];

export type LogChanges = Partial<Record<LogParam, string | null>>;

/** Usage's filters move the same way. Its page is no one vault's, so it
 *  has the one param the log does not: the vault. */
export type UsageChanges = Partial<Record<"vault" | "session", string | null>>;

/**
 * `pathname` with `current`'s params and `changes` applied. A null or empty
 * change removes its key. A change to a filter starts the list over, so it
 * drops the cursor too: a cursor only continues the list it came from.
 */
export const logHref = (
  pathname: string,
  current: URLSearchParams,
  changes: LogChanges | UsageChanges,
): string => {
  const query = new URLSearchParams(current);
  const filterChanged = Object.keys(changes).some((key) => key !== "cursor");
  if (filterChanged) query.delete("cursor");
  for (const [key, value] of Object.entries(changes)) {
    if (value) query.set(key, value);
    else query.delete(key);
  }
  const qs = query.toString();
  return qs ? `${pathname}?${qs}` : pathname;
};

/** What a link into the log narrows to. A relative `time` is pinned to
 *  `now`; `days` (UTC, first and last) is a range of whole days. */
export interface ActivityLinkFilters {
  vault?: string | null;
  session?: string | null;
  result?: string | null;
  time?: Exclude<TimeSpan, "any" | "range">;
  days?: { first: string; last?: string };
}

/** The URL changes that narrow a log to `filters`. A time filter always
 *  carries its `from` (and a range its `to`): the log reads its span from
 *  them, so `?time=` alone would name a span while showing all time. */
const linkChanges = (
  filters: Omit<ActivityLinkFilters, "vault">,
  now: number,
): LogChanges => {
  const changes: LogChanges = {
    session: filters.session,
    result: filters.result,
  };
  if (filters.days) {
    const { from, to } = daysBounds(filters.days.first, filters.days.last);
    return { ...changes, time: "range", from, to };
  }
  if (filters.time) {
    return { ...changes, time: filters.time, from: fromOf(filters.time, now) };
  }
  return changes;
};

/**
 * The log over `filters`. Activity is a vault's page, so the link needs a
 * vault: with none in `filters` (a count over every vault) there is no log
 * to open, and the answer is undefined. `now` is given so a test can fix it.
 */
export const activityHref = (
  orgId: string,
  filters: ActivityLinkFilters = {},
  now: number = Date.now(),
): string | undefined => {
  const { vault, ...rest } = filters;
  return vault ? vaultActivityHref(orgId, vault, rest, now) : undefined;
};

/** A vault's Activity narrowed the same way (the vault is the page's). */
export const vaultActivityHref = (
  orgId: string,
  vaultId: string,
  filters: Omit<ActivityLinkFilters, "vault"> = {},
  now: number = Date.now(),
): string => {
  const [path = "", query] = vaultPath(orgId, vaultId, "activity").split("?");
  return logHref(path, new URLSearchParams(query), linkChanges(filters, now));
};

/** The whole window a usage series covers, its first day to its last, as
 *  log filters. Empty when the series has no days. */
export const usageSpan = (
  byDay: readonly { date: string }[],
): ActivityLinkFilters => {
  const first = byDay[0]?.date;
  const last = byDay.at(-1)?.date;
  return first && last ? { days: { first, last } } : {};
};

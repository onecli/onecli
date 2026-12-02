import { screenPath, vaultPath } from "@/lib/navigation";
import { daysBounds, fromOf, type TimeSpan } from "./activity-words";

/**
 * The log's place in the URL: its filters and its page. The same keys on
 * the Activity page and on a vault's Activity tab, whose other params
 * (`?tab=`) are kept as they are.
 */
export const LOG_PARAMS = [
  "vault",
  "agent",
  "result",
  "time",
  "from",
  "to",
  "cursor",
] as const;

export type LogParam = (typeof LOG_PARAMS)[number];

export type LogChanges = Partial<Record<LogParam, string | null>>;

/**
 * `pathname` with `current`'s params and `changes` applied. A null or empty
 * change removes its key. A change to a filter starts the list over, so it
 * drops the cursor too: a cursor only continues the list it came from.
 */
export const logHref = (
  pathname: string,
  current: URLSearchParams,
  changes: LogChanges,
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
  agent?: string | null;
  result?: string | null;
  time?: Exclude<TimeSpan, "any" | "range">;
  days?: { first: string; last?: string };
}

/** The URL changes that narrow a log to `filters`. A time filter always
 *  carries its `from` (and a range its `to`): the log reads its span from
 *  them, so `?time=` alone would name a span while showing all time. */
const linkChanges = (filters: ActivityLinkFilters, now: number): LogChanges => {
  const changes: LogChanges = {
    vault: filters.vault,
    agent: filters.agent,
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

/** `/o/<orgId>/activity` narrowed to `filters`: the one way to link into
 *  the Activity page. `now` is given so a test can fix it. */
export const activityHref = (
  orgId: string,
  filters: ActivityLinkFilters = {},
  now: number = Date.now(),
): string =>
  logHref(
    screenPath(orgId, "activity"),
    new URLSearchParams(),
    linkChanges(filters, now),
  );

/** A vault's Activity tab narrowed the same way (the vault is the page's). */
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

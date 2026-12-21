import { usageActivityPath } from "@/lib/navigation";
import { daysBounds, fromOf, type TimeSpan } from "./activity-words";

/**
 * The log's place in the URL: its filters and its page. Usage's Activity
 * tab holds them as they are, beside its own `?vault=`. A session's panel
 * holds them under a prefix (`logParam`), apart from the list under it.
 */
export const LOG_PARAMS = [
  "q",
  "session",
  "result",
  "time",
  "from",
  "to",
  "cursor",
] as const;

export type LogParam = (typeof LOG_PARAMS)[number];

export type LogChanges = Partial<Record<LogParam, string | null>>;

/** Usage's own filters move the same way: the vault (its pages are no one
 *  vault's) and the span of days its Summary counts. */
export type UsageChanges = Partial<Record<"vault" | "days", string | null>>;

/** A log key as the URL holds it: itself, or under `prefix` ("log" and
 *  "cursor": `logCursor`). */
export const logParam = (key: string, prefix = ""): string =>
  prefix ? `${prefix}${key.charAt(0).toUpperCase()}${key.slice(1)}` : key;

/**
 * `pathname` with `current`'s params and `changes` applied. A null or empty
 * change removes its key. A change to a filter starts the list over, so it
 * drops the cursor too: a cursor only continues the list it came from.
 * With a `prefix`, the log's keys are read and written under it (`cursor`
 * as `logCursor` for "log"): a log drawn over another list keeps its page
 * apart from that list's.
 */
export const logHref = (
  pathname: string,
  current: URLSearchParams,
  changes: LogChanges & UsageChanges,
  prefix = "",
): string => {
  const query = new URLSearchParams(current);
  const filterChanged = Object.keys(changes).some((key) => key !== "cursor");
  if (filterChanged) query.delete(logParam("cursor", prefix));
  for (const [key, value] of Object.entries(changes)) {
    if (value) query.set(logParam(key, prefix), value);
    else query.delete(logParam(key, prefix));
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
 * The log over `filters`: Usage's Activity tab, narrowed to them. With no
 * vault in `filters` it is the log of every vault. `now` is given so a
 * test can fix it.
 */
export const activityHref = (
  orgId: string,
  filters: ActivityLinkFilters = {},
  now: number = Date.now(),
): string => {
  const { vault, ...rest } = filters;
  return logHref(usageActivityPath(orgId), new URLSearchParams(), {
    vault,
    ...linkChanges(rest, now),
  });
};

/** One vault's requests in that log, narrowed the same way. */
export const vaultActivityHref = (
  orgId: string,
  vaultId: string,
  filters: Omit<ActivityLinkFilters, "vault"> = {},
  now: number = Date.now(),
): string => activityHref(orgId, { ...filters, vault: vaultId }, now);

/** The whole window a usage series covers, its first day to its last, as
 *  log filters. Empty when the series has no days. */
export const usageSpan = (
  byDay: readonly { date: string }[],
): ActivityLinkFilters => {
  const first = byDay[0]?.date;
  const last = byDay.at(-1)?.date;
  return first && last ? { days: { first, last } } : {};
};

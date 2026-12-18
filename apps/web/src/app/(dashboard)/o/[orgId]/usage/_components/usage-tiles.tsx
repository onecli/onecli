"use client";

import Link from "next/link";
import { cn } from "@onecli/ui/lib/utils";
import type { Usage } from "@/lib/api/v2-usage";
import {
  activityHref,
  usageSpan,
  type ActivityLinkFilters,
} from "@/lib/screens/activity/log-href";
import { dayLabel } from "@/lib/screens/usage/day-series";

/** The vault and session the page counts, carried to the log it opens. */
export interface UsageScope {
  vault: string | null;
  session: string | null;
}

export interface UsageTilesProps {
  usage: Usage;
  /** Given, each tile that counts requests opens the log over them. */
  orgId?: string;
  scope?: UsageScope;
}

/** The share of a total, to one decimal: "93.3". "0" with no total. */
export const percentOf = (count: number, total: number): string =>
  total === 0 ? "0" : (Math.round((count / total) * 1000) / 10).toString();

const countOf = (usage: Usage, result: string): number =>
  usage.byResult.find((row) => row.result === result)?.count ?? 0;

/** The first day with a request, or null. */
const firstDay = (usage: Usage): string | null =>
  usage.byDay.find(({ count }) => count > 0)?.date ?? null;

interface Tile {
  key: string;
  value: string;
  caption: string;
  /** The log this tile counts: the same days (UTC) and result. None for
   *  a count the log does not list (credits). */
  log?: ActivityLinkFilters;
}

/**
 * Three tiles: requests, then credits used (hosted, when the API counts
 * them in `extra.credits`) or today's requests (the public build), then
 * the share allowed. When every request is today's, today's tile would
 * only repeat the first, so it counts the agent sessions that made them.
 * Always three, so no tile is ever an empty hole.
 */
export const usageTiles = (usage: Usage): Tile[] => {
  const since = firstDay(usage);
  const credits = usage.extra.credits;
  const last = usage.byDay.at(-1)?.date;
  const today = usage.byDay.at(-1)?.count ?? 0;
  const allowed = countOf(usage, "allowed");
  const blocked = countOf(usage, "blocked");
  const span = usageSpan(usage.byDay);
  const sessions = usage.bySession.length;
  return [
    {
      key: "requests",
      value: usage.total.toLocaleString(),
      caption: since
        ? `Requests · since ${dayLabel(since)}`
        : `Requests · last ${usage.days} days`,
      log: span,
    },
    credits !== undefined
      ? {
          key: "credits",
          value: credits.toLocaleString(),
          caption: `Credits used · about ${Math.round(credits / usage.days).toLocaleString()} a day`,
        }
      : today === usage.total
        ? {
            key: "sessions",
            value: sessions.toLocaleString(),
            caption: sessions === 1 ? "Agent session" : "Agent sessions",
            log: span,
          }
        : {
            key: "today",
            value: today.toLocaleString(),
            caption: "Requests today (UTC)",
            ...(last && { log: { days: { first: last } } }),
          },
    {
      key: "allowed",
      value: usage.total === 0 ? "–" : `${percentOf(allowed, usage.total)}%`,
      caption: `Allowed · ${blocked.toLocaleString()} blocked`,
      log: { ...span, result: "allowed" },
    },
  ];
};

export const UsageTiles = ({ usage, orgId, scope }: UsageTilesProps) => (
  <dl className="grid gap-3 sm:grid-cols-3 sm:gap-4">
    {usageTiles(usage).map(({ key, value, caption, log }) => {
      const href =
        orgId && log ? activityHref(orgId, { ...scope, ...log }) : null;
      // The pair sits straight in its `div` (all a `dl` may hold). A tile
      // that opens the log stretches its caption's link over the whole
      // card, so the card is the target and the caption is the name.
      return (
        <div
          key={key}
          data-tile={key}
          className={cn(
            "bg-card relative flex flex-col-reverse items-center gap-1 rounded-lg border px-4 py-5 text-center",
            href &&
              "hover:border-border-strong focus-within:ring-ring transition-colors focus-within:ring-2",
          )}
        >
          <dt className="text-muted-foreground text-xs">
            {href ? (
              <Link
                href={href}
                className="outline-none after:absolute after:inset-0 after:rounded-lg"
              >
                {caption}
              </Link>
            ) : (
              caption
            )}
          </dt>
          <dd className="text-primary text-2xl font-semibold tabular-nums sm:text-3xl">
            {value}
          </dd>
        </div>
      );
    })}
  </dl>
);

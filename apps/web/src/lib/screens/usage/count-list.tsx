"use client";

import Link from "next/link";
import { Badge } from "@onecli/ui/components/badge";
import { cn } from "@onecli/ui/lib/utils";
import type { Named } from "@/lib/api/v2-usage";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { shortId } from "@/lib/screens/activity/activity-words";

/** The bar's colour: the brand by default, a result's colour by result. */
export type CountTone = "primary" | "allow" | "ask" | "block" | "muted";

const TONE: Record<CountTone, string> = {
  primary: "bg-primary",
  allow: "bg-chart-1",
  ask: "bg-chart-2",
  block: "bg-chart-3",
  muted: "bg-chart-5",
};

export interface CountRow {
  key: string;
  label: string;
  count: number;
  href?: string;
  tone?: CountTone;
  /** Drawn quieter: what the row names is gone (a removed agent). */
  quiet?: boolean;
}

export interface CountListProps {
  title: string;
  rows: CountRow[];
  /** What an empty list says. */
  empty: string;
  /** The count the badge in the corner shows: "1,560 requests". */
  total?: number;
  /** Keep the rows in the given order instead of largest first. */
  ordered?: boolean;
}

/** A name for an id from the first page of names, or its short form. */
export const nameOf = (names: Named[] | undefined, id: string): string =>
  names?.find((named) => named.id === id)?.name ?? shortId(id);

/**
 * One "By ..." card: each row is a label, a bar the width of its share of
 * the largest, and the count. The count is in words beside the bar, so the
 * bar is never the only sign.
 */
export const CountList = ({
  title,
  rows,
  empty,
  total,
  ordered = false,
}: CountListProps) => {
  const top = Math.max(1, ...rows.map(({ count }) => count));
  const sorted = ordered ? rows : [...rows].sort((a, b) => b.count - a.count);
  return (
    <section className="bg-card flex flex-col gap-4 rounded-lg border p-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium">{title}</h2>
        {total !== undefined && (
          <Badge
            variant="outline"
            className="text-muted-foreground font-normal tabular-nums"
          >
            {total.toLocaleString()} {total === 1 ? "request" : "requests"}
          </Badge>
        )}
      </div>
      {sorted.length === 0 ? (
        <p className="text-muted-foreground text-sm">{empty}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {sorted.map(
            ({ key, label, count, href, tone = "primary", quiet }) => (
              // A name gets the same room on a phone: "Removed agent
              // 4f7c2a9e…" keeps the start of its id, and the bars still
              // line up.
              <li
                key={key}
                className="grid grid-cols-[minmax(0,10rem)_1fr_auto] items-center gap-3 text-sm sm:grid-cols-[minmax(0,10rem)_1fr_3.5rem]"
              >
                {href ? (
                  <Link
                    href={href}
                    className={cn(
                      TEXT_LINK_CLASS,
                      "min-w-0 truncate",
                      quiet && "text-muted-foreground",
                    )}
                    title={label}
                  >
                    {label}
                  </Link>
                ) : (
                  <span
                    className={cn(
                      "min-w-0 truncate",
                      quiet && "text-muted-foreground",
                    )}
                    title={label}
                  >
                    {label}
                  </span>
                )}
                <div className="bg-muted h-1 rounded-none" aria-hidden="true">
                  <div
                    className={cn("h-full rounded-none", TONE[tone])}
                    style={{ width: `${(count / top) * 100}%` }}
                  />
                </div>
                <span className="text-right font-medium tabular-nums">
                  {count.toLocaleString()}
                </span>
              </li>
            ),
          )}
        </ul>
      )}
    </section>
  );
};

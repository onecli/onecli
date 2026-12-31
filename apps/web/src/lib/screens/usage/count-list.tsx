"use client";

import { useState } from "react";
import Link from "next/link";
import { Badge } from "@onecli/ui/components/badge";
import { cn } from "@onecli/ui/lib/utils";
import type { Named } from "@/lib/api/v2-usage";
import { InPlaceLink } from "@/lib/components/in-place-link";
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
  /** Under the label, quieter: what tells two rows of one label apart
   *  (the start of a session's id). */
  detail?: string;
  count: number;
  href?: string;
  /** `href` is this page with something over it (a session's panel): a
   *  click opens it in place, and the page stays where it is scrolled to. */
  inPlace?: boolean;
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
  /** Show this many rows at first, with a button for the rest. Left out:
   *  every row. */
  limit?: number;
  /** For the card itself: its place in a column (`flex-1` to fill it). */
  className?: string;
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
  limit,
  className,
}: CountListProps) => {
  const [all, setAll] = useState(false);
  const top = Math.max(1, ...rows.map(({ count }) => count));
  const sorted = ordered ? rows : [...rows].sort((a, b) => b.count - a.count);
  const cut = limit !== undefined && sorted.length > limit;
  const shown = cut && !all ? sorted.slice(0, limit) : sorted;
  return (
    <section
      className={cn(
        "bg-card flex flex-col gap-4 rounded-lg border p-4",
        className,
      )}
    >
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
          {shown.map(
            ({
              key,
              label,
              detail,
              count,
              href,
              inPlace,
              tone = "primary",
              quiet,
            }) => {
              const RowLink = inPlace ? InPlaceLink : Link;
              // A detail is part of the name, on a line of its own: two
              // rows of one label read apart to a screen reader too.
              const nameClass = cn(
                detail ? "flex min-w-0 flex-col" : "min-w-0 truncate",
                quiet && "text-muted-foreground",
              );
              const text = detail ? (
                <>
                  <span className="truncate">{label}</span>{" "}
                  <span className="text-muted-foreground truncate font-mono text-xs">
                    {detail}
                  </span>
                </>
              ) : (
                label
              );
              return (
                // A name gets the same room on a phone: "Removed agent
                // 4f7c2a9e…" keeps the start of its id, and the bars still
                // line up.
                <li
                  key={key}
                  className="grid grid-cols-[minmax(0,10rem)_1fr_auto] items-center gap-3 text-sm sm:grid-cols-[minmax(0,10rem)_1fr_3.5rem]"
                >
                  {href ? (
                    <RowLink
                      href={href}
                      className={cn(TEXT_LINK_CLASS, nameClass)}
                      title={label}
                    >
                      {text}
                    </RowLink>
                  ) : (
                    <span className={nameClass} title={label}>
                      {text}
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
              );
            },
          )}
        </ul>
      )}
      {cut ? (
        <button
          type="button"
          aria-expanded={all}
          onClick={() => setAll((now) => !now)}
          className="text-brand-ink focus-visible:ring-ring self-start text-sm font-medium outline-none hover:underline focus-visible:ring-2"
        >
          {all ? "Show fewer" : `Show all ${sorted.length.toLocaleString()}`}
        </button>
      ) : null}
    </section>
  );
};

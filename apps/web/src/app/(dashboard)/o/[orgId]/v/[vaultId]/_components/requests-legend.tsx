import Link from "next/link";
import { cn } from "@onecli/ui/lib/utils";
import type { Usage } from "@/lib/api/v2-usage";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { formatCount } from "./format-count";
import { RESULT_SERIES } from "./stacked-requests";

/** The log's result filter for each series. */
const RESULT_FILTER = {
  allowed: "allowed",
  approval: "approval",
  blocked: "blocked",
} as const satisfies Record<(typeof RESULT_SERIES)[number]["key"], string>;

export interface RequestsLegendProps {
  byDay: Usage["byDay"];
  /** Given, each total over zero is a link to the log at that result, as a
   *  day with requests opens the log over that day. Null for a total no one
   *  result filter lists exactly. */
  resultHref?: (result: string) => string | null;
}

/** The chart's key, with each result's total over the days shown. */
export const RequestsLegend = ({ byDay, resultHref }: RequestsLegendProps) => (
  <ul
    aria-label="Totals by result"
    className="flex flex-wrap gap-x-4 gap-y-1 text-xs"
  >
    {RESULT_SERIES.map(({ key, label, color }) => {
      const total = byDay.reduce((sum, day) => sum + day.byResult[key], 0);
      const inner = (
        <>
          <span
            aria-hidden="true"
            className="size-2 rounded-none"
            style={{ backgroundColor: color }}
          />
          <span className="text-muted-foreground">{label}</span>
          <span className="font-medium tabular-nums">{formatCount(total)}</span>
        </>
      );
      const href =
        total > 0 ? (resultHref?.(RESULT_FILTER[key]) ?? null) : null;
      return (
        <li key={key} className="flex items-center">
          {href ? (
            <Link
              href={href}
              className={cn(TEXT_LINK_CLASS, "flex items-center gap-1.5")}
            >
              {inner}
            </Link>
          ) : (
            <span className="flex items-center gap-1.5">{inner}</span>
          )}
        </li>
      );
    })}
  </ul>
);

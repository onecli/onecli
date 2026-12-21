"use client";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import { ACTIVITY_RESULTS, type ActivityResult } from "@/lib/api/v2-activity";
import type { Named } from "@/lib/api/v2-usage";
import {
  RESULT_WORDS,
  TIME_SPANS,
  TIME_SPAN_ORDER,
  timeSpanFrom,
  type TimeSpan,
} from "./activity-words";
import { ALL, NamedFilter } from "./named-filter";

export interface ActivityFiltersValue {
  /** The Vault filter's pick. Only where the log is over every vault. */
  vault?: string | null;
  result: ActivityResult | null;
  time: TimeSpan;
}

export interface ActivityFiltersProps {
  value: ActivityFiltersValue;
  onChange: (next: Partial<ActivityFiltersValue>) => void;
  /** The vaults, for the Vault filter. Left out or null: no such filter
   *  (a log that is one vault's). */
  vaults?: Named[] | null;
  /** How the Time filter names a range of days from a link: "26 Nov". */
  rangeLabel?: string;
}

const isResult = (value: string): value is ActivityResult =>
  ACTIVITY_RESULTS.some((result) => result === value);

/** Vault, result and time, for the request log. A session is found by
 *  the log's search, not picked from a list. */
export const ActivityFilters = ({
  value,
  onChange,
  vaults = null,
  rangeLabel = TIME_SPANS.range.label,
}: ActivityFiltersProps) => (
  <div
    className="flex flex-wrap items-center gap-2"
    role="group"
    aria-label="Filters"
  >
    {vaults ? (
      <NamedFilter
        label="Vault"
        allLabel="All vaults"
        className="w-40"
        items={vaults}
        value={value.vault ?? null}
        onChange={(vault) => onChange({ vault })}
      />
    ) : null}
    <Select
      value={value.result ?? ALL}
      onValueChange={(next) =>
        onChange({ result: isResult(next) ? next : null })
      }
    >
      <SelectTrigger className="w-44" aria-label="Result">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>All results</SelectItem>
        {ACTIVITY_RESULTS.map((result) => (
          <SelectItem key={result} value={result}>
            {RESULT_WORDS[result]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
    <Select
      value={value.time}
      onValueChange={(next) => onChange({ time: timeSpanFrom(next) })}
    >
      <SelectTrigger className="w-40" aria-label="Time">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {TIME_SPAN_ORDER.map((span) => (
          <SelectItem key={span} value={span}>
            {TIME_SPANS[span].label}
          </SelectItem>
        ))}
        {/* A range comes from a chart's day or a count, never from this
            list: it shows while it is the filter, named by its days. */}
        {value.time === "range" ? (
          <SelectItem value="range">{rangeLabel}</SelectItem>
        ) : null}
      </SelectContent>
    </Select>
  </div>
);

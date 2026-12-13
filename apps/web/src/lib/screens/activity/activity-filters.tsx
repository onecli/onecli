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
  shortId,
  timeSpanFrom,
  type TimeSpan,
} from "./activity-words";

/** The select value that means "no filter". Not an id the API makes. */
export const ALL = "all";

export interface ActivityFiltersValue {
  /** The Vault filter's pick. Only where the log is over every vault. */
  vault?: string | null;
  session: string | null;
  result: ActivityResult | null;
  time: TimeSpan;
}

export interface ActivityFiltersProps {
  value: ActivityFiltersValue;
  onChange: (next: Partial<ActivityFiltersValue>) => void;
  /** The vaults, for the Vault filter. Left out or null: no such filter
   *  (a log that is one vault's). */
  vaults?: Named[] | null;
  /** The first sessions, for the Session filter. Null hides it (a session page). */
  sessions: Named[] | null;
  /** How the Time filter names a range of days from a link: "26 Nov". */
  rangeLabel?: string;
}

const isResult = (value: string): value is ActivityResult =>
  ACTIVITY_RESULTS.some((result) => result === value);

/** A picked id that is not in the first page still shows, by its short id. */
export const withPicked = (list: Named[], picked: string | null): Named[] =>
  picked && !list.some(({ id }) => id === picked)
    ? [...list, { id: picked, name: shortId(picked) }]
    : list;

/** Agent session, result and time, for the request log. */
export const ActivityFilters = ({
  value,
  onChange,
  vaults = null,
  sessions,
  rangeLabel = TIME_SPANS.range.label,
}: ActivityFiltersProps) => (
  <div
    className="flex flex-wrap items-center gap-2"
    role="group"
    aria-label="Filters"
  >
    {vaults ? (
      <Select
        value={value.vault ?? ALL}
        onValueChange={(next) =>
          onChange({ vault: next === ALL ? null : next })
        }
      >
        <SelectTrigger className="w-40" aria-label="Vault">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>All vaults</SelectItem>
          {withPicked(vaults, value.vault ?? null).map(({ id, name }) => (
            <SelectItem key={id} value={id}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ) : null}
    {sessions ? (
      <Select
        value={value.session ?? ALL}
        onValueChange={(next) =>
          onChange({ session: next === ALL ? null : next })
        }
      >
        <SelectTrigger className="w-44" aria-label="Agent session">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>All sessions</SelectItem>
          {withPicked(sessions, value.session).map(({ id, name }) => (
            <SelectItem key={id} value={id}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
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

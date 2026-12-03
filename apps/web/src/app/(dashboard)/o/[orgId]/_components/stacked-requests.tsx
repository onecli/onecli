"use client";

import { useRouter } from "next/navigation";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@onecli/ui/components/chart";
import { cn } from "@onecli/ui/lib/utils";
import type { Usage } from "@/lib/api/v2-usage";
import { ChartDayLinks, plotInset } from "@/lib/screens/usage/chart-day-links";
import { dayLabel } from "@/lib/screens/usage/day-series";
import { PLOT_HEIGHT } from "./overview-requests";

/** The three results the chart stacks, bottom first, with their colours.
 *  The chart tokens are the policy's own colours in both themes. */
export const RESULT_SERIES = [
  { key: "allowed", label: "Allowed", color: "var(--chart-1)" },
  { key: "approval", label: "Asked first", color: "var(--chart-2)" },
  { key: "blocked", label: "Blocked", color: "var(--chart-3)" },
] as const;

const CONFIG = Object.fromEntries(
  RESULT_SERIES.map(({ key, label, color }) => [key, { label, color }]),
) satisfies ChartConfig;

/** "Today" for the last day, as the mock writes it. "26 Nov" for others. */
const axisLabel = (date: string, last: boolean) =>
  last ? "Today" : dayLabel(date);

export interface StackedRequestsProps {
  byDay: Usage["byDay"];
  /** What the chart is, for a screen reader. */
  label: string;
  /** Given, each day opens the log over that day: a click on its bar, or
   *  its link for the keyboard. */
  dayHref?: (date: string) => string;
}

const Y_AXIS_WIDTH = 36;

/** The least room between two day labels, in pixels. 48 keeps the step
 *  even from Today back at every width ("Today" is narrower than a date). */
const DAY_LABEL_GAP = 48;

/** The axis with no requests: a few grid lines over an empty plot, not a
 *  flat line. recharts collapses a stack of zeros to one point unless the
 *  domain may overflow the data, so the empty plot sets `allowDataOverflow`.
 *  With requests, recharts' own rounded-up top stays. */
const EMPTY_DOMAIN: [number, number] = [0, 4];

/**
 * Requests a day, stacked by result: allowed, asked first, blocked. The
 * same counts sit in a table a screen reader reads, since the bars alone
 * say nothing to one. With `dayHref`, each day opens the log over that
 * day: its bar for the mouse, a link over its column for the keyboard.
 * With no requests at all it draws the empty plot: axis, grid lines and
 * day labels, at the same height.
 */
export const StackedRequests = ({
  byDay,
  label,
  dayHref,
}: StackedRequestsProps) => {
  const router = useRouter();
  const empty = byDay.every((day) => day.count === 0);
  const data = byDay.map(({ date, count, byResult }, i) => ({
    date,
    count,
    day: axisLabel(date, i === byDay.length - 1),
    ...byResult,
  }));
  return (
    <figure className="relative flex flex-col">
      <ChartContainer
        config={CONFIG}
        className={cn(
          "aspect-auto w-full",
          dayHref && "[&_.recharts-bar-rectangle]:cursor-pointer",
        )}
        aria-hidden="true"
        style={{ height: PLOT_HEIGHT }}
      >
        <BarChart data={data} accessibilityLayer={false} barCategoryGap="40%">
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="day"
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            // Today, then back as many days as fit at an even step: recharts
            // drops a label that would come within the gap of the next. A
            // laptop shows every other day, as the mock; a phone one in five.
            interval="preserveEnd"
            minTickGap={DAY_LABEL_GAP}
          />
          <YAxis
            allowDecimals={false}
            tickLine={false}
            axisLine={false}
            width={Y_AXIS_WIDTH}
            domain={empty ? EMPTY_DOMAIN : [0, "auto"]}
            allowDataOverflow={empty}
            // As the mock: the baseline is the axis, so no 0 tick. With no
            // requests, no number at all: the grid holds no scale yet.
            tickFormatter={(value: number) =>
              value === 0 || empty ? "" : String(value)
            }
          />
          <ChartTooltip content={<ChartTooltipContent />} />
          {RESULT_SERIES.map(({ key }) => (
            <Bar
              key={key}
              dataKey={key}
              stackId="results"
              fill={`var(--color-${key})`}
              maxBarSize={18}
              onClick={
                dayHref
                  ? (_bar, index) => {
                      const day = data[index];
                      if (day) router.push(dayHref(day.date));
                    }
                  : undefined
              }
            />
          ))}
        </BarChart>
      </ChartContainer>
      {dayHref ? (
        <ChartDayLinks
          days={data.map(({ date, day, count }) => ({
            date,
            label: day,
            count,
          }))}
          dayHref={dayHref}
          inset={plotInset(Y_AXIS_WIDTH)}
        />
      ) : null}
      <figcaption className="sr-only">
        <table>
          <caption>{label}</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              {RESULT_SERIES.map(({ key, label: name }) => (
                <th key={key} scope="col">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.map((row) => (
              <tr key={row.date}>
                <th scope="row">{row.day}</th>
                {RESULT_SERIES.map(({ key }) => (
                  <td key={key}>{row[key]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </figcaption>
    </figure>
  );
};

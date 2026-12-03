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
import {
  CHART_RESULTS,
  dayLabel,
  daySeries,
} from "@/lib/screens/usage/day-series";

const STACKED = {
  allowed: { label: "Allowed", color: "var(--chart-1)" },
  asked: { label: "Asked first", color: "var(--chart-2)" },
  blocked: { label: "Blocked", color: "var(--chart-3)" },
  other: { label: "Not recorded", color: "var(--chart-5)" },
} satisfies ChartConfig;

/** The legend's swatch per result: the same tokens the bars use. */
const SWATCH = {
  allowed: "bg-chart-1",
  asked: "bg-chart-2",
  blocked: "bg-chart-3",
  other: "bg-chart-5",
} as const;

const TOTAL = {
  count: { label: "Requests", color: "var(--chart-1)" },
} satisfies ChartConfig;

export interface UsageChartProps {
  byDay: Usage["byDay"];
  /** Given, each day opens the log over that day: a click on its bar, or
   *  its link for the keyboard. */
  dayHref?: (date: string) => string;
}

const Y_AXIS_WIDTH = 36;

/**
 * "Requests per day": stacked by result when the API sends each day's
 * results, the day's total otherwise. The legend lists only the results
 * drawn, and a table under it says the same counts to a screen reader.
 */
export const UsageChart = ({ byDay, dayHref }: UsageChartProps) => {
  const router = useRouter();
  const { stacked, points } = daySeries(byDay);
  const data = points.map((point) => ({ ...point, day: dayLabel(point.date) }));
  const results = stacked
    ? CHART_RESULTS.filter(
        (key) => key !== "other" || points.some((p) => p.other > 0),
      )
    : [];
  const keys: string[] = stacked ? results : ["count"];
  const config: ChartConfig = stacked ? STACKED : TOTAL;
  const days = data.map(({ day }) => day);
  const ticks =
    days.length > 2
      ? [days[0], days[Math.floor(days.length / 2)], days.at(-1)].filter(
          (day): day is string => day !== undefined,
        )
      : days;

  return (
    <figure className="flex flex-col gap-3" data-stacked={stacked}>
      <div className="relative">
        <ChartContainer
          config={config}
          className={cn(
            "h-48 w-full sm:h-56",
            dayHref && "[&_.recharts-bar-rectangle]:cursor-pointer",
          )}
          aria-hidden="true"
        >
          <BarChart data={data} accessibilityLayer={false}>
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="day"
              ticks={ticks}
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              interval="preserveStartEnd"
            />
            <YAxis
              allowDecimals={false}
              tickLine={false}
              axisLine={false}
              width={Y_AXIS_WIDTH}
            />
            <ChartTooltip content={<ChartTooltipContent />} />
            {keys.map((key) => (
              <Bar
                key={key}
                dataKey={key}
                stackId="day"
                fill={`var(--color-${key})`}
                onClick={
                  dayHref
                    ? (_bar, index) => {
                        const point = data[index];
                        if (point) router.push(dayHref(point.date));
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
      </div>
      {stacked && (
        <ul
          aria-label="Legend"
          className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs"
        >
          {results.map((key) => (
            <li key={key} className="flex items-center gap-1.5">
              <span
                className={cn("size-2 rounded-none", SWATCH[key])}
                aria-hidden="true"
              />
              {STACKED[key].label}
            </li>
          ))}
        </ul>
      )}
      <figcaption className="sr-only">
        <table>
          <caption>Requests per day, last {data.length} days</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Requests</th>
              {results.map((key) => (
                <th key={key} scope="col">
                  {STACKED[key].label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.map((point) => (
              <tr key={point.date}>
                <th scope="row">{point.day}</th>
                <td>{point.count}</td>
                {results.map((key) => (
                  <td key={key}>{point[key]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </figcaption>
    </figure>
  );
};

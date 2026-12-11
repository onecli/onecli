"use client";

import Link from "next/link";

/** recharts' default margin (5 each side) plus the axes these charts draw:
 *  the Y axis's width on the left, the X axis's 30 px of labels below. */
export const plotInset = (yAxisWidth: number) => ({
  top: 5,
  right: 5,
  bottom: 35,
  left: 5 + yAxisWidth,
});

export interface ChartDayLinksProps {
  /** The chart's days, oldest first, as the bars are drawn. */
  days: readonly { date: string; label: string; count: number }[];
  /** Where one day leads: the log over that day. */
  dayHref: (date: string) => string;
  /** Where the plot sits in the chart box (`plotInset`), so each link's
   *  column lines up with its bar. */
  inset: ReturnType<typeof plotInset>;
}

/**
 * One link a day, laid over a bar chart's columns, for the keyboard and a
 * screen reader: the drawn bars cannot take focus. Tab walks the days, a
 * focused day rings its column, and its name says the day and the count.
 * The mouse goes through to the chart (its tooltip, and its own click on
 * a column), so the links take no pointer. A day with no requests opens
 * nothing, so it is not a link, and it keeps its column without being a
 * list item a screen reader counts.
 */
export const ChartDayLinks = ({ days, dayHref, inset }: ChartDayLinksProps) => (
  <ol
    aria-label="Requests by day"
    className="pointer-events-none absolute flex"
    style={inset}
  >
    {days.map(({ date, label, count }) =>
      count > 0 ? (
        <li key={date} className="flex-1">
          <Link
            href={dayHref(date)}
            aria-label={`${label}, ${count.toLocaleString()} ${count === 1 ? "request" : "requests"}`}
            className="focus-visible:ring-ring block h-full rounded-sm outline-none focus-visible:ring-2"
          />
        </li>
      ) : (
        <li key={date} className="flex-1" aria-hidden="true" />
      ),
    )}
  </ol>
);

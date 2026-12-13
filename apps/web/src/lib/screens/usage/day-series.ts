import type { Usage } from "@/lib/api/v2-usage";

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/**
 * A UTC day, YYYY-MM-DD, as every chart and caption writes it: "26 Nov",
 * day then month, in every locale.
 */
export const dayLabel = (date: string): string => {
  const at = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(at.getTime())) return date;
  return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]}`;
};

/** A result as the chart stacks it: allowed, asked first, blocked (rate
 *  limited included, as the API counts it), and older rows with none. */
export type ChartResult = "allowed" | "asked" | "blocked" | "other";

export const CHART_RESULTS: readonly ChartResult[] = [
  "allowed",
  "asked",
  "blocked",
  "other",
];

type ApiDay = Usage["byDay"][number];
/** A day as the chart takes it: its counts by result may be missing (an
 *  answer from before the API sent them), and then it draws the total. */
type Day = Omit<ApiDay, "byResult"> & Partial<Pick<ApiDay, "byResult">>;

export interface DayPoint extends Record<ChartResult, number> {
  date: string;
  count: number;
}

export interface DaySeries {
  /** True when every day carries its counts by result. */
  stacked: boolean;
  points: DayPoint[];
}

/**
 * The chart's days. When every day carries `byResult`, each splits into
 * allowed, asked first, blocked, and other (rows written before a result
 * was kept: the day's count less the three). When any day lacks it, every
 * day is its total alone. One place decides.
 */
export const daySeries = (days: readonly Day[]): DaySeries => {
  const stacked =
    days.length > 0 && days.every((day) => day.byResult !== undefined);
  const points = days.map((day): DayPoint => {
    const by = stacked ? day.byResult : undefined;
    const allowed = by?.allowed ?? 0;
    const asked = by?.approval ?? 0;
    const blocked = by?.blocked ?? 0;
    return {
      date: day.date,
      count: day.count,
      allowed,
      asked,
      blocked,
      other: by ? Math.max(0, day.count - allowed - asked - blocked) : 0,
    };
  });
  return { stacked, points };
};

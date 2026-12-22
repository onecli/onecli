import { USAGE_SPANS, type UsageDays } from "@/lib/api/v2-usage";

/** The span Usage counts over until another is picked: its address with
 *  no `?days=`. */
export const USAGE_DAYS: UsageDays = 30;

/** Reads `?days=`: a span the API counts, else the page's own. */
export const usageDaysFrom = (raw: string | null): UsageDays =>
  USAGE_SPANS.find((days) => String(days) === raw) ?? USAGE_DAYS;

/** `?days=` for a span: none for the page's own, so its address stays
 *  bare. */
export const usageDaysParam = (days: UsageDays): string | null =>
  days === USAGE_DAYS ? null : String(days);

/** A span as the Time filter names it: "Last 14 days". */
export const usageDaysLabel = (days: UsageDays): string => `Last ${days} days`;

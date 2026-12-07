const DAY: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  year: "numeric",
};

/** `iso`'s parts in `options`, read by type. Null: not a time. */
const partsOf = (
  iso: string,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
) => {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const parts = new Intl.DateTimeFormat(locale, options).formatToParts(at);
  return (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
};

/**
 * A day as the design writes it, day first in every locale: "3 Nov 2026".
 * The month name follows the locale; the order does not, so en-US reads
 * the same as en-GB.
 */
export const dateLabel = (iso: string, locale?: string): string => {
  const part = partsOf(iso, locale, DAY);
  return part ? `${part("day")} ${part("month")} ${part("year")}` : "";
};

/**
 * An instant to the second, as a log reads it: the day as `dateLabel`
 * writes it, a 24-hour time and the zone, "3 Nov 2026, 14:05:09 UTC".
 * `timeZone` unset: the browser's own, named as the locale names it
 * ("GMT+2", "EST").
 */
export const exactTimeLabel = (
  iso: string,
  { timeZone, locale }: { timeZone?: string; locale?: string } = {},
): string => {
  const part = partsOf(iso, locale, {
    ...DAY,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZone,
    timeZoneName: "short",
  });
  return part
    ? `${part("day")} ${part("month")} ${part("year")}, ${part("hour")}:${part("minute")}:${part("second")} ${part("timeZoneName")}`
    : "";
};

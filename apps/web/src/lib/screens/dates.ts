/**
 * A day as the design writes it, day first in every locale: "3 Nov 2026".
 * The month name follows the locale; the order does not, so en-US reads
 * the same as en-GB.
 */
export const dateLabel = (iso: string, locale?: string): string => {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const parts = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  return `${part("day")} ${part("month")} ${part("year")}`;
};

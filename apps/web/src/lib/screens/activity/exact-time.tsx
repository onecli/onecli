import { exactTimeLabel } from "@/lib/screens/dates";

/**
 * An instant to the second in the browser's zone, with UTC under it (once,
 * where the browser's zone is UTC). The browser's zone is read where this
 * draws, so it draws only in the browser: a tooltip or a dialog. The UTC
 * line is dimmed rather than muted, so it keeps its contrast on a
 * tooltip's inverted colours as well as on a card.
 */
export const ExactTime = ({ iso }: { iso: string }) => {
  const local = exactTimeLabel(iso);
  const utc = exactTimeLabel(iso, { timeZone: "UTC" });
  return (
    <time dateTime={iso} className="flex flex-col tabular-nums">
      <span>{local}</span>
      {utc === local ? null : <span className="opacity-75">{utc}</span>}
    </time>
  );
};

import { formatRelative } from "@onecli/api/lib/format";
import { ExactTimeTip } from "@/lib/components/exact-time-tip";

/** When a row happened, relative ("2h ago"), with the exact time in the
 *  browser's zone and in UTC on hover and on focus. */
export const TimeCell = ({ iso }: { iso: string }) => (
  <ExactTimeTip
    iso={iso}
    side="bottom"
    align="start"
    className="text-muted-foreground text-xs tabular-nums"
  >
    {formatRelative(iso)}
  </ExactTimeTip>
);

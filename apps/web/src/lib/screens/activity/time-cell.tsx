import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { formatRelative } from "@onecli/api/lib/format";
import { ExactTime } from "./exact-time";

/** How long the pointer rests before the exact time shows: the column is
 *  dense, and a pointer passing down it should open none. */
const EXACT_TIME_DELAY_MS = 300;

/** When a row happened, relative ("2h ago"), with the exact time in the
 *  browser's zone and in UTC on hover. */
export const TimeCell = ({ iso }: { iso: string }) => (
  <Tooltip delayDuration={EXACT_TIME_DELAY_MS}>
    <TooltipTrigger asChild>
      <time
        dateTime={iso}
        className="text-muted-foreground text-xs tabular-nums"
      >
        {formatRelative(iso)}
      </time>
    </TooltipTrigger>
    <TooltipContent side="bottom" align="start">
      <ExactTime iso={iso} />
    </TooltipContent>
  </Tooltip>
);

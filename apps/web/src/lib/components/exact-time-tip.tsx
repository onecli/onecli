import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { cn } from "@onecli/ui/lib/utils";
import { TOOLTIP_REST_MS } from "./tooltip-rest";
import { ExactTime } from "./exact-time";

export interface ExactTimeTipProps extends Pick<
  React.ComponentProps<typeof TooltipContent>,
  "side" | "align"
> {
  iso: string;
  /** The time in words ("2h ago", "in 4 days"). */
  children: React.ReactNode;
  className?: string;
}

/**
 * A time in words with its exact moment, in the browser's zone and in
 * UTC, on hover and on keyboard focus: the words alone do not say the day.
 * Activity's Time column and a session's Expires column draw it.
 */
export const ExactTimeTip = ({
  iso,
  children,
  className,
  side,
  align,
}: ExactTimeTipProps) => (
  <Tooltip delayDuration={TOOLTIP_REST_MS}>
    <TooltipTrigger asChild>
      <time
        dateTime={iso}
        // Focusable, so the keyboard reaches the moment the pointer does.
        tabIndex={0}
        className={cn(
          "focus-visible:ring-ring rounded-sm outline-none focus-visible:ring-2",
          className,
        )}
      >
        {children}
      </time>
    </TooltipTrigger>
    <TooltipContent side={side} align={align}>
      <ExactTime iso={iso} />
    </TooltipContent>
  </Tooltip>
);

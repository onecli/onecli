import { cn } from "@onecli/ui/lib/utils";
import { Countdown } from "@/lib/components/countdown";
import { secondsLeft, timeLeftWords } from "./time-left-words";

export interface TimeLeftProps {
  /** When the request is refused unanswered. ISO 8601 that reads as a
   *  time (`readsAsTime`). */
  expiresAt: string;
  /** When the gateway held it: the count never shows more than the hold. */
  createdAt: string | null;
  className?: string;
}

/**
 * How long a waiting request has left: "2 min left", then "41 s left", then
 * "About to run out" once the count is spent and the request is still
 * listed. It only draws: the request keeps its answers whatever this says,
 * since the count is the device's clock. The day and time are on hover.
 */
export const TimeLeft = ({
  expiresAt,
  createdAt,
  className,
}: TimeLeftProps) => (
  <Countdown
    expiresAt={expiresAt}
    words={(now) => timeLeftWords(secondsLeft(expiresAt, createdAt, now))}
    className={cn("text-ask-foreground", className)}
  />
);

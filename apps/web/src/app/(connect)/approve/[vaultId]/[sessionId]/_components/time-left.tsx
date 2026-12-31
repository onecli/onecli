import { Countdown } from "@/app/(connect)/_components/countdown";
import { secondsLeft, timeLeftWords } from "./approve-words";

export interface TimeLeftProps {
  /** When the request is refused unanswered. ISO 8601 that reads as a
   *  time (`readsAsTime`). */
  expiresAt: string;
  /** When the gateway held it: the count never shows more than the hold. */
  createdAt: string | null;
}

/**
 * How long the request has left: "2 min 41 s left", then "About to run
 * out" once the count is spent and the request is still listed. It only
 * draws: the card keeps its buttons whatever this says, since the count is
 * the device's clock. The day and time are on hover. Only this line ticks.
 */
export const TimeLeft = ({ expiresAt, createdAt }: TimeLeftProps) => (
  <p className="text-ask-foreground flex items-center gap-2 text-sm font-medium">
    <span className="bg-ask size-2 shrink-0 rounded-none" aria-hidden="true" />
    <Countdown
      expiresAt={expiresAt}
      words={(now) => timeLeftWords(secondsLeft(expiresAt, createdAt, now))}
    />
  </p>
);

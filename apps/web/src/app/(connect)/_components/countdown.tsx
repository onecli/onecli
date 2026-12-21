"use client";

import { cn } from "@onecli/ui/lib/utils";
import { useNow } from "@/hooks/use-now";
import { momentOf } from "@/lib/screens/sessions/session-words";

export interface CountdownProps {
  /** When the wait ends, ISO 8601. */
  expiresAt: string;
  /** What to say at `now` (ms since the epoch). */
  words: (now: number) => string;
  className?: string;
}

/**
 * How long something has left, read again every second, with the day and
 * time on hover. Its own component, so a tick redraws this line and
 * nothing around it.
 */
export const Countdown = ({ expiresAt, words, className }: CountdownProps) => {
  const now = useNow();
  return (
    <time
      dateTime={expiresAt}
      title={momentOf(expiresAt)}
      className={cn("tabular-nums", className)}
    >
      {words(now)}
    </time>
  );
};

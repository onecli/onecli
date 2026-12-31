"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import { AgentText } from "./agent-text";
import {
  isLongText,
  ONLY_A_PART,
  SHOW_ALL_TEXT,
  SHOW_LESS,
  SHOW_MORE,
  wasCut,
} from "./request-text-words";

export interface RequestTextProps {
  text: string;
  /** The app shows this text formatted: it is drawn that way here. */
  formatted: boolean;
}

/**
 * A long value of a waiting request (an issue's description, an email's
 * body), in a box of its own. A long one is folded to its first lines, and
 * a button opens the rest, so what the person decides on stays on one
 * screen. The fade and the button say there is more. The gateway shows
 * only a part of a very long text: a line says so, opened or not. The button
 * takes the keyboard's focus clear of the answers, which stay at the bottom
 * of the screen.
 */
export const RequestText = ({ text, formatted }: RequestTextProps) => {
  const [open, setOpen] = useState(false);
  const id = useId();
  const long = isLongText(text);
  const cut = wasCut(text);
  const folded = long && !open;
  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5">
      <div
        id={id}
        translate="no"
        className={cn(
          "relative w-full min-w-0 border px-3 py-3 sm:px-4",
          folded &&
            "max-h-44 overflow-hidden short:max-h-[clamp(3rem,100dvh_-_19rem,9rem)]",
        )}
      >
        {formatted ? (
          <AgentText text={text} />
        ) : (
          <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">
            {text}
          </p>
        )}
        {folded ? (
          <div
            aria-hidden="true"
            className="from-card pointer-events-none absolute inset-x-0 bottom-0 h-14 max-h-1/2 bg-linear-to-t to-transparent"
          />
        ) : null}
      </div>
      {long ? (
        <Button
          type="button"
          variant="link"
          className="text-brand-ink h-auto scroll-mb-40 px-0 py-1 font-medium no-underline hover:underline pointer-coarse:min-h-11"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((shown) => !shown)}
        >
          {open ? SHOW_LESS : cut ? SHOW_MORE : SHOW_ALL_TEXT}
        </Button>
      ) : null}
      {cut ? (
        <p className="text-muted-foreground text-xs">{ONLY_A_PART}</p>
      ) : null}
    </div>
  );
};

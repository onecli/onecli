"use client";

import { useCallback, useRef, useState } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { TOOLTIP_REST_MS } from "./tooltip-rest";

export interface CutTextTipProps {
  /** The whole text. */
  text: string;
  /** One element that draws the text and may cut it (`truncate`,
   *  `line-clamp-2`). It takes the pointer and the keyboard: plain text
   *  takes `tabIndex={0}` and `CUT_TEXT_FOCUS`. */
  children: React.ReactElement;
}

/** The focus ring of a plain text child, so the keyboard sees where it is
 *  as it opens the tooltip the pointer does. */
export const CUT_TEXT_FOCUS =
  "focus-visible:ring-ring outline-none focus-visible:ring-2";

/** The element draws less than all of its text. A pixel is rounding: a
 *  cut takes a letter or more. */
const isCut = (element: HTMLElement | null) =>
  element !== null &&
  (element.scrollWidth > element.clientWidth + 1 ||
    element.scrollHeight > element.clientHeight + 1);

/**
 * A text that may be cut short, with the whole of it in a tooltip on hover
 * and on keyboard focus, only while it is cut: a name that fits says
 * nothing more. It is measured as the tooltip would open, so a column
 * that narrows or widens is judged as it is then.
 */
export const CutTextTip = ({ text, children }: CutTextTipProps) => {
  const element = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const keep = useCallback((node: HTMLElement | null) => {
    element.current = node;
  }, []);
  return (
    <Tooltip
      open={open}
      onOpenChange={(next) => setOpen(next && isCut(element.current))}
      delayDuration={TOOLTIP_REST_MS}
    >
      <TooltipTrigger asChild ref={keep}>
        {children}
      </TooltipTrigger>
      <TooltipContent
        side="top"
        align="start"
        className="max-w-80 wrap-anywhere"
      >
        {text}
      </TooltipContent>
    </Tooltip>
  );
};

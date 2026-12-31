"use client";

import { useEffect, useEffectEvent, useRef, type ReactNode } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { cn } from "@onecli/ui/lib/utils";
import { useMediaQuery } from "@/hooks/use-media-query";
import { FittedText } from "./fitted-text";

export interface InfoHintProps {
  /** What the note says. */
  children: ReactNode;
  /** The square's name for a screen reader, like "About this page". */
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * A square "?" and its pale green note: the shadcn tooltip, restyled from
 * outside. A mouse opens it on hover, the keyboard on focus, and a click
 * keeps it open. A tooltip alone closes on a press and ignores a touch,
 * which would leave a phone with a "?" that does nothing: here a tap
 * opens the note and a second tap closes it, as does a touch anywhere
 * else. The note opens to the right of the "?", or under it on a phone,
 * where the right has no room. The tooltip's own arrow is hidden: Radix
 * sets its svg to `display: block` inline, so the hide is on the span
 * that holds it.
 */
export const InfoHint = ({
  children,
  label,
  open,
  onOpenChange,
}: InfoHintProps) => {
  // Narrower than `sm`: the right of a title has no room for the note.
  const phone = !useMediaQuery("(min-width: 40rem)");
  // On a touch screen the button reaches 12px past the square (below):
  // the note keeps its distance from the square, not from the button.
  const reach = useMediaQuery("(pointer: coarse)") ? 12 : 0;
  const trigger = useRef<HTMLButtonElement>(null);
  const note = useRef<HTMLDivElement>(null);
  // Whether the press now ending began with a finger or a pen on an open
  // note. Read at the press, before a tap's focus can open the note.
  const tapOnOpen = useRef(false);

  // A press anywhere else closes the note at once. Radix waits for a
  // touch's click, and a click that opens a sheet or a dialog would leave
  // the note open behind it. A touch that starts a scroll closes it too.
  const closeOnPressElsewhere = useEffectEvent((event: PointerEvent) => {
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (trigger.current?.contains(target) || note.current?.contains(target))
      return;
    onOpenChange(false);
  });
  useEffect(() => {
    if (!open) return;
    const onPress = (event: PointerEvent) => closeOnPressElsewhere(event);
    document.addEventListener("pointerdown", onPress, true);
    return () => document.removeEventListener("pointerdown", onPress, true);
  }, [open]);

  return (
    <Tooltip open={open} onOpenChange={onOpenChange}>
      <TooltipTrigger
        ref={trigger}
        aria-label={label}
        data-open={open ? "" : undefined}
        className={cn(
          "group/hint inline-grid shrink-0 place-items-center outline-none",
          // A finger needs 44px: on a touch screen the button reaches 12px
          // past the square on every side, and its margin gives the room
          // back, so the square stays where it is. Raised over the row
          // below, which would otherwise paint over its lower edge (the
          // sticky header, z-10, still covers it).
          "pointer-coarse:relative pointer-coarse:z-1 pointer-coarse:-m-3 pointer-coarse:p-3",
        )}
        // The tooltip's own press handlers close it: the click decides.
        onPointerDown={(event) => {
          event.preventDefault();
          tapOnOpen.current = event.pointerType !== "mouse" && open;
        }}
        onClick={(event) => {
          event.preventDefault();
          // A finger has no hover to leave: its second tap closes. A mouse
          // or the keyboard keeps the note open.
          onOpenChange(!tapOnOpen.current);
          tapOnOpen.current = false;
        }}
      >
        <span
          aria-hidden="true"
          className={cn(
            "border-border-strong text-muted-foreground grid size-5 place-items-center border text-xs leading-none font-semibold transition-[background-color,border-color,color] duration-150 ease-out",
            "group-hover/hint:border-brand-ink group-hover/hint:bg-brand-ink group-hover/hint:text-background",
            "group-data-[open]/hint:border-brand-ink group-data-[open]/hint:bg-brand-ink group-data-[open]/hint:text-background",
            "group-focus-visible/hint:ring-ring group-focus-visible/hint:ring-2",
          )}
        >
          ?
        </span>
      </TooltipTrigger>
      <TooltipContent
        ref={note}
        side={phone ? "bottom" : "right"}
        // On a phone the note runs back from the "?" to the page's edge, so
        // it lines up with the title instead of starting mid-line.
        align={phone ? "end" : "center"}
        sideOffset={(phone ? 8 : 12) - reach}
        collisionPadding={16}
        // A press on the "?" is not a press elsewhere: it keeps the note.
        onPointerDownOutside={(event) => {
          if (
            event.target instanceof Node &&
            trigger.current?.contains(event.target)
          )
            event.preventDefault();
        }}
        className={cn(
          "bg-brand-wash border-brand-ink/15 text-foreground hint-motion border px-3 py-[9px] text-left text-[13px] leading-[1.45] text-pretty",
          "w-max max-w-[min(452px,calc(100vw-2rem),var(--radix-tooltip-content-available-width,452px))]",
          "[&>span:has(>svg)]:hidden",
        )}
      >
        <FittedText>{children}</FittedText>
      </TooltipContent>
    </Tooltip>
  );
};

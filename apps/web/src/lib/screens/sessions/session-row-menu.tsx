"use client";

import { useRef } from "react";
import { CalendarClock, CircleStop, MoreHorizontal } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";

export interface SessionRowMenuProps {
  /** The session's name, for the button's label. */
  name: string;
  /** Each is given the menu's own button: the dialog that opens next
   *  gives the keyboard back to it when it closes. */
  onChangeEnd: (opener: HTMLElement | null) => void;
  onEnd: (opener: HTMLElement | null) => void;
}

/**
 * Red text on the menu's plain focus fill: the menu's own destructive
 * variant tints the row, which fails AA (see `VaultRowMenu`).
 */
const DESTRUCTIVE_ROW =
  "text-destructive focus:text-destructive [&_svg]:!text-destructive";

/** A live session's "more actions" menu: Change end and End. */
export const SessionRowMenu = ({
  name,
  onChangeEnd,
  onEnd,
}: SessionRowMenuProps) => {
  const button = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={button}
          variant="ghost"
          size="icon-sm"
          aria-label={`More actions for ${name}`}
        >
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => onChangeEnd(button.current)}>
          <CalendarClock aria-hidden="true" />
          Change end
        </DropdownMenuItem>
        <DropdownMenuItem
          className={DESTRUCTIVE_ROW}
          onSelect={() => onEnd(button.current)}
        >
          <CircleStop aria-hidden="true" />
          End session
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

"use client";

import { useRef } from "react";
import Link from "next/link";
import {
  CalendarClock,
  CircleStop,
  Logs,
  MoreHorizontal,
  Pencil,
} from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";
import { InPlaceLink } from "@/lib/components/in-place-link";

export interface SessionRowMenuProps {
  /** The session's name, for the button's label. */
  name: string;
  /** The session is not over: it can be renamed, its end moved, and
   *  ended. One that is over keeps those lines, switched off. */
  live: boolean;
  /** Where the session's log is: its panel, which opens on Activity. */
  logsHref: string;
  /** `logsHref` is this page with the panel over it: it opens in place. */
  inPlace?: boolean;
  /** Each is given the menu's own button: the dialog that opens next
   *  gives the keyboard back to it when it closes. */
  onRename: (opener: HTMLElement | null) => void;
  onChangeEnd: (opener: HTMLElement | null) => void;
  onEnd: (opener: HTMLElement | null) => void;
}

/**
 * Red text on the menu's plain focus fill: the menu's own destructive
 * variant tints the row, which fails AA (see `VaultRowMenu`).
 */
const DESTRUCTIVE_ROW =
  "text-destructive focus:text-destructive [&_svg]:!text-destructive";

/**
 * A session row's one control: its "more actions" menu, the same four
 * lines on every row. Every session has its log. One that is not over can
 * also be renamed, have its end moved and be ended. On one that is over
 * those three are switched off, so the menu reads the same from row to
 * row and says what is no longer possible.
 */
export const SessionRowMenu = ({
  name,
  live,
  logsHref,
  inPlace = false,
  onRename,
  onChangeEnd,
  onEnd,
}: SessionRowMenuProps) => {
  const button = useRef<HTMLButtonElement>(null);
  const LogsLink = inPlace ? InPlaceLink : Link;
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
        <DropdownMenuItem asChild>
          <LogsLink href={logsHref}>
            <Logs aria-hidden="true" />
            View session logs
          </LogsLink>
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={!live}
          onSelect={() => onRename(button.current)}
        >
          <Pencil aria-hidden="true" />
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={!live}
          onSelect={() => onChangeEnd(button.current)}
        >
          <CalendarClock aria-hidden="true" />
          Change end
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={!live}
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

"use client";

import { useRef } from "react";
import {
  ArrowRightLeft,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";

export interface ServiceMenuProps {
  /** Each is given the menu's own button: the dialog that opens next
   *  gives the keyboard back to it when it closes. */
  onRename: (opener: HTMLElement | null) => void;
  /** Left out for an app: an app cannot be moved. */
  onMove?: (opener: HTMLElement | null) => void;
  /** Left out for a key: only an app is signed in to again. */
  onReconnect?: (opener: HTMLElement | null) => void;
  onDelete: (opener: HTMLElement | null) => void;
}

/** As the vault menu's destructive row: red text on the plain focus fill
 *  (the menu's own `variant="destructive"` tint falls under AA). */
const DESTRUCTIVE_ROW =
  "text-destructive focus:text-destructive [&_svg]:!text-destructive";

/**
 * A service's "more" menu, at the top of its page: Rename, Move (a key),
 * Reconnect (an app), then Delete apart from the rest. Everyone who can
 * see the service is offered each, and the API decides: a refusal is
 * explained in the dialog that opens.
 */
export const ServiceMenu = ({
  onRename,
  onMove,
  onReconnect,
  onDelete,
}: ServiceMenuProps) => {
  const button = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button ref={button} variant="ghost" size="icon" aria-label="More">
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => onRename(button.current)}>
          <Pencil aria-hidden="true" />
          Rename
        </DropdownMenuItem>
        {onMove ? (
          <DropdownMenuItem onSelect={() => onMove(button.current)}>
            <ArrowRightLeft aria-hidden="true" />
            Move
          </DropdownMenuItem>
        ) : null}
        {onReconnect ? (
          <DropdownMenuItem onSelect={() => onReconnect(button.current)}>
            <RefreshCw aria-hidden="true" />
            Reconnect
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className={DESTRUCTIVE_ROW}
          onSelect={() => onDelete(button.current)}
        >
          <Trash2 aria-hidden="true" />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

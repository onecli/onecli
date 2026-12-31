"use client";

import { useRef } from "react";
import {
  MoreHorizontal,
  Pencil,
  RefreshCw,
  SquarePen,
  Trash2,
} from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { InPlaceLink } from "@/lib/components/in-place-link";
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
  /** Left out for a key: only an app is signed in to again. Null while how
   *  the app connects is not known: the line is there, and cannot be
   *  pressed yet. */
  onReconnect?: ((opener: HTMLElement | null) => void) | null;
  /** That line's word: Reconnect for an app that signs in, Configure for
   *  one given its keys in a form. */
  reconnectLabel?: "Reconnect" | "Configure";
  onDelete: (opener: HTMLElement | null) => void;
  /** The menu ends the service's row in a list: its button names the
   *  service and is a row's size, and Edit leads the lines, opening the
   *  service's panel over the list (`href`). Left out in that panel. */
  row?: { name: string; href: string };
}

/** As the vault menu's destructive row: red text on the plain focus fill
 *  (the menu's own `variant="destructive"` tint falls under AA). */
const DESTRUCTIVE_ROW =
  "text-destructive focus:text-destructive [&_svg]:!text-destructive";

/**
 * A service's "more" menu, at the top of its panel and at the end of its
 * row in a list: Edit (a row only: it opens the panel), Rename, Reconnect
 * (an app, or Configure for one given its keys in a form), then Delete
 * apart from the rest. Everyone who can see the
 * service is offered each, and the API decides: a refusal is explained in
 * the dialog that opens.
 */
export const ServiceMenu = ({
  onRename,
  onReconnect,
  reconnectLabel = "Reconnect",
  onDelete,
  row,
}: ServiceMenuProps) => {
  const button = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={button}
          variant="ghost"
          size={row ? "icon-sm" : "icon"}
          aria-label={row ? `More actions for ${row.name}` : "More"}
        >
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {row ? (
          <DropdownMenuItem asChild>
            <InPlaceLink href={row.href}>
              <SquarePen aria-hidden="true" />
              Edit
            </InPlaceLink>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={() => onRename(button.current)}>
          <Pencil aria-hidden="true" />
          Rename
        </DropdownMenuItem>
        {onReconnect !== undefined ? (
          <DropdownMenuItem
            disabled={onReconnect === null}
            onSelect={() => onReconnect?.(button.current)}
          >
            <RefreshCw aria-hidden="true" />
            {reconnectLabel}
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

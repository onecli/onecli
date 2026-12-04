"use client";

import { useRef } from "react";
import {
  History,
  ImageOff,
  ImageUp,
  KeyRound,
  MoreHorizontal,
  Pencil,
  Trash2,
} from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";

export interface VaultRowMenuProps {
  /** The vault's name, for the button's label. */
  name: string;
  /** Each is given the menu's own button: the dialog that opens next
   *  gives the keyboard back to it when it closes. Left out, the menu does
   *  not offer it: a personal vault is never renamed or deleted. */
  onRename?: (opener: HTMLElement | null) => void;
  onDelete?: (opener: HTMLElement | null) => void;
  /** Given, the menu offers "Change image": it opens the file picker, so
   *  no dialog gives the keyboard back. */
  onChangeImage?: () => void;
  /** Given, the menu offers "Remove image": the vault has one. */
  onRemoveImage?: () => void;
  /** Given, the menu offers "External sources". Left out, it does not:
   *  a list of vaults has no panel to open. */
  onSources?: (opener: HTMLElement | null) => void;
  /** Given, the menu offers "Recently deleted": the dialog of the vault's
   *  deleted items, given the menu's button like the others. */
  onRecentlyDeleted?: (opener: HTMLElement | null) => void;
}

/**
 * A destructive row, without the menu's own `variant="destructive"`: that
 * one paints a red tint under the red text when focused, which is 4.39:1
 * in light and 4.21:1 in dark, under AA. Red text on the menu's plain
 * focus fill passes in both (`colour-contrast.test.ts` pins it).
 */
const DESTRUCTIVE_ROW =
  "text-destructive focus:text-destructive [&_svg]:!text-destructive";

/**
 * A vault's "more actions" menu. The list does not say who may manage a
 * vault, so the actions given are offered to everyone who can see it, and
 * the API decides: a refusal is explained in the dialog. With no action
 * given there is no menu at all.
 */
export const VaultRowMenu = ({
  name,
  onRename,
  onDelete,
  onChangeImage,
  onRemoveImage,
  onSources,
  onRecentlyDeleted,
}: VaultRowMenuProps) => {
  const button = useRef<HTMLButtonElement>(null);
  if (
    !onRename &&
    !onDelete &&
    !onChangeImage &&
    !onRemoveImage &&
    !onSources &&
    !onRecentlyDeleted
  )
    return null;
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
        {onRename ? (
          <DropdownMenuItem onSelect={() => onRename(button.current)}>
            <Pencil aria-hidden="true" />
            Rename
          </DropdownMenuItem>
        ) : null}
        {onChangeImage ? (
          <DropdownMenuItem onSelect={onChangeImage}>
            <ImageUp aria-hidden="true" />
            Change image
          </DropdownMenuItem>
        ) : null}
        {onRemoveImage ? (
          <DropdownMenuItem onSelect={onRemoveImage}>
            <ImageOff aria-hidden="true" />
            Remove image
          </DropdownMenuItem>
        ) : null}
        {onSources ? (
          <DropdownMenuItem onSelect={() => onSources(button.current)}>
            <KeyRound aria-hidden="true" />
            External sources
          </DropdownMenuItem>
        ) : null}
        {onRecentlyDeleted ? (
          <DropdownMenuItem onSelect={() => onRecentlyDeleted(button.current)}>
            <History aria-hidden="true" />
            Recently deleted
          </DropdownMenuItem>
        ) : null}
        {onDelete ? (
          <DropdownMenuItem
            className={DESTRUCTIVE_ROW}
            onSelect={() => onDelete(button.current)}
          >
            <Trash2 aria-hidden="true" />
            Delete vault
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

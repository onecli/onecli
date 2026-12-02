"use client";

import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@onecli/ui/components/sheet";
import type { Item } from "@/lib/api/v2-items";
import { ItemPermissions } from "./item-permissions";
import { permissionsNote } from "./item-permissions-editor";

export interface ManagePermissionsSheetProps {
  /** The item whose permissions are managed. Null: the sheet is closed. */
  item: Pick<Item, "id" | "kind" | "name"> | null;
  /** The item's vault, for the note. Null while it is not known. */
  vaultName: string | null;
  onClose: () => void;
  /** Where the keyboard goes once the sheet is closed: the Manage button. */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * "What agents may do" with one item, from a list: a sheet at the right
 * with the same controls the item page has. An app's tools in their groups,
 * or a key's one level. Nothing is sent until Save.
 */
export const ManagePermissionsSheet = ({
  item,
  vaultName,
  onClose,
  onCloseAutoFocus,
}: ManagePermissionsSheetProps) => (
  <Sheet
    open={item !== null}
    onOpenChange={(open) => {
      if (!open) onClose();
    }}
  >
    <SheetContent
      side="right"
      className="w-full gap-0 sm:max-w-[560px]"
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <SheetHeader className="border-b">
        <SheetTitle className="truncate pr-6">
          Manage permissions · {item?.name}
        </SheetTitle>
        <SheetDescription>{permissionsNote(vaultName)}</SheetDescription>
      </SheetHeader>
      {item ? (
        <ItemPermissions
          key={item.id}
          item={item}
          vaultName={vaultName}
          layout="sheet"
          onCancel={onClose}
        />
      ) : null}
    </SheetContent>
  </Sheet>
);

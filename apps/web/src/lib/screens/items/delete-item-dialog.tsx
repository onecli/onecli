"use client";

import type { Item } from "@/lib/api/v2-items";
import { ConfirmWriteDialog } from "./confirm-write-dialog";
import {
  itemWriteProblem,
  type ItemWriteProblem,
  type ScreenWrite,
} from "./item-writes";

export interface DeleteItemDialogProps {
  item: Pick<Item, "id" | "name">;
  /** What the delete takes away, and from whom. */
  warning: string;
  /** The screen's delete, sent the item's id. */
  write: ScreenWrite<string>;
  /** The refusal in words. A vault's item's, unless the screen has its own. */
  problemOf?: (error: unknown) => ItemWriteProblem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus: (event: Event) => void;
  /** The item is gone. The dialog has already closed. */
  onDeleted: () => void;
}

const deleteProblem = (error: unknown) => itemWriteProblem(error, "delete");

const DELETE_ACTION = {
  idle: "Delete item",
  busy: "Deleting…",
  variant: "destructive",
} as const;

/** "Delete item?", with the screen's words for what it takes away. */
export const DeleteItemDialog = ({
  item,
  warning,
  problemOf = deleteProblem,
  onDeleted,
  ...dialog
}: DeleteItemDialogProps) => (
  <ConfirmWriteDialog
    {...dialog}
    title={`Delete ${item.name}?`}
    description={warning}
    input={item.id}
    problemOf={problemOf}
    action={DELETE_ACTION}
    onDone={onDeleted}
  />
);

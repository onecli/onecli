"use client";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useRenameItem } from "@/hooks/use-items";
import type { Item } from "@/lib/api/v2-items";
import { NameForm } from "@/lib/components/name-form";
import { NAME_MAX } from "@/lib/screens/add-item/add-item-words";
import { itemWriteProblem } from "./item-writes";

export interface RenameItemDialogProps {
  item: Pick<Item, "id" | "name" | "kind">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus: (event: Event) => void;
}

/** The field's own rule, checked before anything is sent. */
const nameProblem = (name: string): string | null => {
  const trimmed = name.trim();
  if (trimmed === "") return "Give the item a name.";
  if (trimmed.length > NAME_MAX)
    return `Use ${NAME_MAX} characters or fewer for the name.`;
  return null;
};

/**
 * "Rename item", from the item's menu. The field starts with the item's
 * name each time the dialog opens (its content is mounted only while
 * open). The same name is no change: nothing is sent.
 */
export const RenameItemDialog = ({
  item,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: RenameItemDialogProps) => {
  const rename = useRenameItem();

  const close = (next: boolean) => {
    if (rename.isPending) return;
    if (!next) rename.reset();
    onOpenChange(next);
  };

  const submit = (name: string) => {
    if (name === item.name) return close(false);
    rename
      .mutateAsync({ id: item.id, name })
      .then(() => {
        rename.reset();
        onOpenChange(false);
      })
      .catch(() => undefined);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>Rename item</DialogTitle>
          <DialogDescription>
            {item.kind === "app"
              ? "Only the name shown here changes. The connection stays as it is."
              : "Only the name changes. Agents keep using the key as before."}
          </DialogDescription>
        </DialogHeader>
        <NameForm
          initialName={item.name}
          nameProblem={nameProblem}
          submitLabel="Save"
          pendingLabel="Saving…"
          submitVariant="brand"
          pending={rename.isPending}
          problem={
            rename.isError ? itemWriteProblem(rename.error, "rename") : null
          }
          onSubmit={submit}
          onEdit={() => rename.reset()}
          onCancel={() => close(false)}
        />
      </DialogContent>
    </Dialog>
  );
};

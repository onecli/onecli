"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@onecli/ui/components/alert-dialog";
import { PendingLabel } from "@/lib/components/pending-label";
import { useDestroyItem } from "@/hooks/use-items";
import type { Item } from "@/lib/api/v2-items";
import { destroyItemWarning } from "@/lib/screens/items/item-words";
import { itemWriteProblem } from "@/lib/screens/items/item-writes";

export interface DestroyItemDialogProps {
  item: Pick<Item, "id" | "name">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * "Delete forever?": its own confirm, apart from Restore, because this one
 * cannot be taken back. It stays open until the API answers, so a refusal
 * shows here.
 */
export const DestroyItemDialog = ({
  item,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: DestroyItemDialogProps) => {
  const destroyItem = useDestroyItem();
  const problem = destroyItem.isError
    ? itemWriteProblem(destroyItem.error, "destroy")
    : null;

  const close = (next: boolean) => {
    if (destroyItem.isPending) return;
    if (!next) destroyItem.reset();
    onOpenChange(next);
  };

  // `isPending` is set at once by `mutate`, and the button is disabled on
  // it: a second click cannot send a second destroy.
  const confirm = () => {
    if (destroyItem.isPending) return;
    destroyItem
      .mutateAsync(item.id)
      .then(() => {
        destroyItem.reset();
        onOpenChange(false);
      })
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open} onOpenChange={close}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {item.name} forever?</AlertDialogTitle>
          <AlertDialogDescription>
            {destroyItemWarning(item.name)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            {problem.requestId ? (
              <span className="mt-1 block text-xs">
                Request id:{" "}
                <span className="font-mono">{problem.requestId}</span>
              </span>
            ) : null}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={destroyItem.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={destroyItem.isPending}
            onClick={(event) => {
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={destroyItem.isPending}
              busy="Deleting forever…"
              idle="Delete forever"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

"use client";

import { useRef, useState } from "react";
import { Loader2, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { useRestoreItem } from "@/hooks/use-items";
import type { Item } from "@/lib/api/v2-items";
import { itemWriteProblem } from "@/lib/screens/items/item-writes";
import { DestroyItemDialog } from "./destroy-item-dialog";

export interface DeletedItemActionsProps {
  item: Pick<Item, "id" | "name">;
}

/**
 * A deleted item's two buttons. Restore acts at once: it takes nothing
 * away. Delete forever is a second, separate button that asks first. A
 * refused restore says why under the buttons. Side by side once the table
 * they sit in (its `@container`) has the room, else one above the other.
 */
export const DeletedItemActions = ({ item }: DeletedItemActionsProps) => {
  const restoreItem = useRestoreItem();
  const [destroyOpen, setDestroyOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const problem = restoreItem.isError
    ? itemWriteProblem(restoreItem.error, "restore")
    : null;

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex flex-col items-end gap-2 @md:flex-row @md:items-center">
        <Button
          variant="outline"
          size="sm"
          disabled={restoreItem.isPending}
          aria-label={`Restore ${item.name}`}
          onClick={() => {
            if (!restoreItem.isPending) restoreItem.mutate(item.id);
          }}
        >
          {restoreItem.isPending ? (
            <Loader2 className="animate-spin" aria-hidden="true" />
          ) : (
            <RotateCcw aria-hidden="true" />
          )}
          {restoreItem.isPending ? "Restoring…" : "Restore"}
        </Button>
        <Button
          ref={opener}
          variant="ghost"
          size="sm"
          className="text-destructive hover:text-destructive"
          disabled={restoreItem.isPending}
          aria-label={`Delete ${item.name} forever`}
          onClick={() => setDestroyOpen(true)}
        >
          <Trash2 aria-hidden="true" />
          Delete forever
        </Button>
      </div>
      {problem ? (
        <p
          role="alert"
          className="text-destructive max-w-xs text-right text-xs"
        >
          {problem.message}
          {problem.requestId ? (
            <span className="mt-1 block">
              Request id: <span className="font-mono">{problem.requestId}</span>
            </span>
          ) : null}
        </p>
      ) : null}
      <DestroyItemDialog
        item={item}
        open={destroyOpen}
        onOpenChange={setDestroyOpen}
        onCloseAutoFocus={(event) => {
          // The row is gone after a destroy: then focus goes where it may.
          if (!opener.current?.isConnected) return;
          event.preventDefault();
          opener.current.focus();
        }}
      />
    </div>
  );
};

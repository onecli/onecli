"use client";

import { useState } from "react";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { Button } from "@onecli/ui/components/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import {
  useLlmKeyOrder,
  useResetLlmKeyOrder,
  useSaveLlmKeyOrder,
} from "@/hooks/use-llm-key-order";
import { V2ApiError } from "@/lib/api/v2-client";
import type { LlmKeyOrder } from "@/lib/api/v2-llm-key-order";
import { LlmKeyOrderRow } from "./llm-key-order-row";

export interface LlmKeyOrderDialogProps {
  vaultId: string;
  /** The provider's order when the dialog opened. */
  order: LlmKeyOrder;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const STALE =
  "A key was added or removed while you were editing. This is the vault's order now.";
const STALE_UNREAD =
  "A key was added or removed while you were editing, and the vault's order could not be read again. Close this and try again.";

/**
 * Edit order: the provider's keys as a list to sort, by drag, by keyboard
 * (Space on a handle, then the arrow keys), or by the up and down buttons.
 * Save writes the whole list, and the list holds still until it answers. A
 * list that is no longer the vault's keys (409) is read again, still
 * holding, and shown with a note. Mounted per opening, so each opening
 * starts from the order it was given.
 */
export const LlmKeyOrderDialog = ({
  vaultId,
  order,
  open,
  onOpenChange,
}: LlmKeyOrderDialogProps) => {
  const [services, setServices] = useState(order.services);
  const [note, setNote] = useState<string | null>(null);
  const current = useLlmKeyOrder(vaultId);
  const save = useSaveLlmKeyOrder(vaultId);
  const reset = useResetLlmKeyOrder(vaultId);
  // After a 409 the list holds still until the order is read again, so
  // the fresh order never replaces a move made meanwhile.
  const [reloading, setReloading] = useState(false);
  const saving = save.isPending || reloading;
  const busy = saving || reset.isPending;

  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const move = (from: number, to: number) => {
    if (busy) return;
    setServices((list) => arrayMove(list, from, to));
    setNote(null);
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const from = services.findIndex((s) => s.id === active.id);
    const to = services.findIndex((s) => s.id === over.id);
    if (from >= 0 && to >= 0) move(from, to);
  };

  /** Reads the order again after a 409 and shows it. */
  const reload = async () => {
    setReloading(true);
    const fresh = await current.refetch();
    setReloading(false);
    const entry = fresh.data?.find((o) => o.provider === order.provider);
    // A failed read keeps the cached order: it is not the vault's now.
    if (fresh.isError || !entry) {
      setNote(STALE_UNREAD);
      return;
    }
    setServices(entry.services);
    setNote(STALE);
  };

  const onSave = () =>
    save.mutate(
      { provider: order.provider, serviceIds: services.map((s) => s.id) },
      {
        onSuccess: () => onOpenChange(false),
        onError: (error) => {
          if (error instanceof V2ApiError && error.status === 409)
            void reload();
          else setNote("Could not save the order. Try again.");
        },
      },
    );

  const onReset = () =>
    reset.mutate(
      { provider: order.provider },
      {
        onSuccess: () => onOpenChange(false),
        onError: () => setNote("Could not go back to the default order."),
      },
    );

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Claude key order</DialogTitle>
          <DialogDescription>
            Agents use the first key that works. When a key is refused, for a
            used up plan or a revoked token, the next one takes over.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {note ? (
            <p role="status" className="text-muted-foreground mb-3 text-sm">
              {note}
            </p>
          ) : null}
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={onDragEnd}
          >
            <SortableContext
              items={services.map((s) => s.id)}
              strategy={verticalListSortingStrategy}
            >
              <ol
                aria-label="Claude keys, first tried first"
                className="flex flex-col gap-1"
              >
                {services.map((service, place) => (
                  <LlmKeyOrderRow
                    key={service.id}
                    service={service}
                    place={place}
                    count={services.length}
                    disabled={busy}
                    onMove={move}
                  />
                ))}
              </ol>
            </SortableContext>
          </DndContext>
        </DialogBody>
        <DialogFooter className="sm:justify-between">
          <Button
            variant="ghost"
            className="pointer-coarse:h-11"
            onClick={onReset}
            disabled={busy || !order.custom}
            loading={reset.isPending}
          >
            {reset.isPending ? "Resetting…" : "Use the default order"}
          </Button>
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <Button
              variant="outline"
              className="pointer-coarse:h-11"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              className="pointer-coarse:h-11"
              onClick={onSave}
              disabled={busy}
              loading={saving}
            >
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

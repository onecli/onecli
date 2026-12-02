"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@onecli/ui/components/alert-dialog";
import { Button } from "@onecli/ui/components/button";
import { useMoveItem } from "@/hooks/use-items";
import { useVaultPicker } from "@/hooks/use-vaults";
import type { Item } from "@/lib/api/v2-items";
import { vaultsPath } from "@/lib/navigation";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { itemWriteProblem } from "./item-writes";
import { VaultPicker, type PickedVault } from "./vault-picker";

export interface MoveItemDialogProps {
  orgId: string;
  item: Pick<Item, "id" | "name" | "vaultId">;
  /** The vault the item is in. Null while its name is not known. */
  fromName: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * Move a key to another vault. A click outside does not close it, only
 * Cancel or Escape. The item's permissions start over with the default in
 * the new vault: the item page shows them after the move.
 */
export const MoveItemDialog = ({
  orgId,
  item,
  fromName,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: MoveItemDialogProps) => {
  const moveItem = useMoveItem();
  const [target, setTarget] = useState<PickedVault | null>(null);
  const toLabelId = useId();

  // The same read as the picker's first list: is there anywhere to go?
  const others = useVaultPicker("", { enabled: open });
  const noOtherVault =
    others.data !== undefined &&
    others.data.nextCursor === null &&
    others.data.data.every((vault) => vault.id === item.vaultId);

  const close = (next: boolean) => {
    if (moveItem.isPending) return;
    if (!next) {
      moveItem.reset();
      setTarget(null);
    }
    onOpenChange(next);
  };

  const confirm = () => {
    if (!target || moveItem.isPending) return;
    moveItem
      .mutateAsync({ id: item.id, vaultId: target.id })
      .then(() => {
        moveItem.reset();
        setTarget(null);
        onOpenChange(false);
      })
      .catch(() => undefined);
  };

  const problem = moveItem.isError
    ? itemWriteProblem(moveItem.error, "move")
    : null;

  return (
    <AlertDialog open={open} onOpenChange={close}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Move &ldquo;{item.name}&rdquo;?</AlertDialogTitle>
          <AlertDialogDescription>
            Agents on the vault it leaves lose it. Agents on the new vault can
            use it from their next request.
          </AlertDialogDescription>
        </AlertDialogHeader>

        {noOtherVault ? (
          <p className="bg-muted text-muted-foreground rounded-md px-3 py-2 text-sm">
            You have no other vault.{" "}
            <Link
              href={vaultsPath(orgId)}
              className="text-foreground focus-visible:ring-ring rounded-sm font-medium underline underline-offset-4 outline-none focus-visible:ring-2"
            >
              Go to Vaults to make one
            </Link>
          </p>
        ) : (
          <div className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[1fr_auto_1fr]">
            <div className="grid min-w-0 gap-1.5">
              <span className="text-muted-foreground text-xs font-medium">
                From
              </span>
              <div className="bg-muted text-muted-foreground flex h-8 items-center rounded-md border px-3 text-sm">
                <span className="truncate">{fromName ?? "This vault"}</span>
              </div>
            </div>
            <ArrowRight
              aria-hidden="true"
              className="text-muted-foreground mb-2 hidden size-4 sm:block"
            />
            <div className="grid min-w-0 gap-1.5">
              <span
                id={toLabelId}
                className="text-muted-foreground text-xs font-medium"
              >
                To
              </span>
              <VaultPicker
                labelledBy={toLabelId}
                value={target}
                exclude={item.vaultId}
                disabled={moveItem.isPending}
                onChange={(vault) => {
                  // A new target: the last refusal was about the old one.
                  if (moveItem.isError) moveItem.reset();
                  setTarget(vault);
                }}
              />
            </div>
          </div>
        )}

        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={moveItem.isPending}>
            Cancel
          </AlertDialogCancel>
          {noOtherVault ? null : (
            <Button
              variant="brand"
              disabled={!target}
              loading={moveItem.isPending}
              onClick={confirm}
            >
              {moveItem.isPending
                ? "Moving…"
                : target
                  ? `Move to ${target.name}`
                  : "Move"}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

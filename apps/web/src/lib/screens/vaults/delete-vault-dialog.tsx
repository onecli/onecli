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
import { useDeleteVault } from "@/hooks/use-vaults";
import type { Vault } from "@/lib/api/v2-vaults";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { vaultWriteProblem } from "./vault-writes";

export interface DeleteVaultDialogProps {
  /** The vault to delete. Kept while the dialog closes. */
  vault: Pick<Vault, "id" | "name" | "itemCount" | "agentCount"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Where the keyboard goes when the dialog has closed. It was opened from
   * a menu, and the menu item it would go back to no longer exists: left
   * alone, focus falls to the top of the page.
   */
  onCloseAutoFocus: (event: Event) => void;
  /** The vault is gone. The dialog has already closed. */
  onDeleted: () => void;
}

const counted = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

/** What goes with the vault, in the words of `DELETE /v2/vaults/{id}`. */
export const deleteVaultWarning = (
  vault: Pick<Vault, "itemCount" | "agentCount">,
): string => {
  const items =
    vault.itemCount === 0
      ? null
      : `Its ${counted(vault.itemCount, "item is", "items are")} deleted with it`;
  const agents =
    vault.agentCount === 0
      ? null
      : `its ${counted(vault.agentCount, "agent is", "agents are")} disconnected`;
  const what =
    items && agents
      ? `${items}, and ${agents}.`
      : items
        ? `${items}.`
        : agents
          ? `${agents.replace(/^its/, "Its")}.`
          : "It has no items and no agents.";
  return `${what} This cannot be undone.`;
};

/** "Delete vault?", from a vault's menu. */
export const DeleteVaultDialog = ({
  vault,
  open,
  onOpenChange,
  onCloseAutoFocus,
  onDeleted,
}: DeleteVaultDialogProps) => {
  const deleteVault = useDeleteVault();
  const problem = deleteVault.isError
    ? vaultWriteProblem(deleteVault.error, "delete")
    : null;

  const close = (next: boolean) => {
    if (deleteVault.isPending) return;
    if (!next) deleteVault.reset();
    onOpenChange(next);
  };

  // `isPending` is set at once by `mutate`, and the button is disabled on
  // it: a second click cannot send a second delete.
  const confirm = () => {
    if (!vault || deleteVault.isPending) return;
    deleteVault
      .mutateAsync(vault.id)
      .then(() => {
        deleteVault.reset();
        onOpenChange(false);
        onDeleted();
      })
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open && vault !== null} onOpenChange={close}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {vault?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {vault ? deleteVaultWarning(vault) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={deleteVault.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={deleteVault.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={deleteVault.isPending}
              busy="Deleting…"
              idle="Delete vault"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

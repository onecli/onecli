"use client";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useRenameVault } from "@/hooks/use-vaults";
import type { Vault } from "@/lib/api/v2-vaults";
import { NameForm } from "@/lib/components/name-form";
import {
  VAULT_NAME_HINT,
  vaultNameProblem,
  vaultWriteProblem,
} from "./vault-writes";

export interface RenameVaultDialogProps {
  /** The vault to rename. Kept while the dialog closes, so its name does
   *  not vanish from the title mid-fade. */
  vault: Pick<Vault, "id" | "name"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Where the keyboard goes when the dialog has closed. It was opened from
   * a menu, and the menu item it would go back to no longer exists: left
   * alone, focus falls to the top of the page.
   */
  onCloseAutoFocus: (event: Event) => void;
}

/** "Rename vault", from a vault's menu. */
export const RenameVaultDialog = ({
  vault,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: RenameVaultDialogProps) => {
  const renameVault = useRenameVault();

  const close = (next: boolean) => {
    if (renameVault.isPending) return;
    if (!next) renameVault.reset();
    onOpenChange(next);
  };

  const submit = (name: string) => {
    if (!vault) return;
    // The same name is no change: no call, no "renamed" toast.
    if (name === vault.name) return close(false);
    renameVault
      .mutateAsync({ id: vault.id, name })
      .then(() => {
        renameVault.reset();
        onOpenChange(false);
      })
      .catch(() => undefined);
  };

  return (
    <Dialog open={open && vault !== null} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>Rename vault</DialogTitle>
          <DialogDescription>
            Agents and services in this vault stay as they are.
          </DialogDescription>
        </DialogHeader>
        <NameForm
          initialName={vault?.name ?? ""}
          nameProblem={vaultNameProblem}
          hint={VAULT_NAME_HINT}
          submitLabel="Save"
          pendingLabel="Saving…"
          pending={renameVault.isPending}
          problem={
            renameVault.isError
              ? vaultWriteProblem(renameVault.error, "rename")
              : null
          }
          onSubmit={submit}
          onEdit={() => renameVault.reset()}
          onCancel={() => close(false)}
        />
      </DialogContent>
    </Dialog>
  );
};

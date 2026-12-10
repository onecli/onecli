"use client";

import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useCreateVault } from "@/hooks/use-vaults";
import { newIdempotencyKey } from "@/lib/api/idempotency-key";
import type { Vault } from "@/lib/api/v2-vaults";
import { NameForm } from "@/lib/components/name-form";
import { VaultTile } from "./vault-tile";
import {
  VAULT_NAME_HINT,
  vaultNameProblem,
  vaultWriteProblem,
} from "./vault-writes";

export interface NewVaultDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The vault was made. The dialog has already closed. */
  onCreated: (vault: Vault) => void;
}

/**
 * "New vault": the vault's tile beside its name, and nothing else the API
 * takes yet (no image, no people: sharing comes with Manage access).
 */
export const NewVaultDialog = ({
  open,
  onOpenChange,
  onCreated,
}: NewVaultDialogProps) => {
  const createVault = useCreateVault();
  // One key per name tried. Sending the same name again (a second click, a
  // retry after a lost answer) repeats the key, so the API makes one vault.
  // Another name is another request and needs another key.
  const [attempt, setAttempt] = useState<{ name: string; key: string } | null>(
    null,
  );

  const close = (next: boolean) => {
    if (createVault.isPending) return;
    if (!next) {
      createVault.reset();
      setAttempt(null);
    }
    onOpenChange(next);
  };

  const submit = (name: string) => {
    const mine =
      attempt?.name === name ? attempt : { name, key: newIdempotencyKey() };
    setAttempt(mine);
    createVault
      .mutateAsync({ name, idempotencyKey: mine.key })
      .then((vault) => {
        setAttempt(null);
        createVault.reset();
        onOpenChange(false);
        onCreated(vault);
      })
      // The refusal is drawn from `createVault.error` below.
      .catch(() => undefined);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New vault</DialogTitle>
          <DialogDescription className="sr-only">
            A vault holds the services your agents use. Only you can use it
            until you share it.
          </DialogDescription>
        </DialogHeader>
        <NameForm
          nameProblem={vaultNameProblem}
          hint={VAULT_NAME_HINT}
          placeholder="Staging…"
          submitLabel="Create vault"
          pendingLabel="Creating…"
          pending={createVault.isPending}
          problem={
            createVault.isError
              ? vaultWriteProblem(createVault.error, "create")
              : null
          }
          onSubmit={submit}
          onEdit={() => createVault.reset()}
          onCancel={() => close(false)}
          tile={(name) => (
            // The tile shows + until a name is typed.
            <VaultTile
              name={name || "+"}
              size="lg"
              data-testid="vault-tile"
              className="mt-6"
            />
          )}
        />
      </DialogContent>
    </Dialog>
  );
};

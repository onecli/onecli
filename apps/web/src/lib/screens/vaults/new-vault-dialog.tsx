"use client";

import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { nextVaultColor } from "@onecli/api/lib/vault-colors";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useCreateVault, useVaults } from "@/hooks/use-vaults";
import { newIdempotencyKey } from "@/lib/api/idempotency-key";
import type { Vault } from "@/lib/api/v2-vaults";
import { NameForm } from "@/lib/components/name-form";
import { LOGO_ACCEPT, logoFileRefusal } from "@/lib/logo-file";
import { VaultTile } from "./vault-tile";
import { freeVaultName, sameNamedVault } from "./vault-words";
import { vaultNameProblem, vaultWriteProblem } from "./vault-writes";

export interface NewVaultDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The vault was made. The dialog has already closed. */
  onCreated: (vault: Vault) => void;
}

/** The name "New vault" starts with, or the first free one after it. */
const DEFAULT_VAULT_NAME = "Engineering";

/**
 * "New vault": the vault's tile beside its name. The tile is a button
 * that picks the vault's image, as on the vault's page: the picked file
 * is drawn in it at once and saved when the vault is made. No people:
 * sharing comes with Manage access.
 */
export const NewVaultDialog = ({
  open,
  onOpenChange,
  onCreated,
}: NewVaultDialogProps) => {
  const createVault = useCreateVault();
  // The colour the vault will get, by the API's own rule: the one the
  // vaults here use least. Drawn from the vaults this person can see, so
  // it can differ from the saved one when others have vaults they cannot.
  // The same vaults say which names are taken.
  const vaults = useVaults("", null, { enabled: open });
  const seen = vaults.data?.data ?? [];
  const color = nextVaultColor(seen.map((vault) => vault.color));
  const names = seen.map((vault) => vault.name);
  // A name already here gets the next free one offered under the field.
  const suggest = (typed: string) => {
    const existing = sameNamedVault(typed, names);
    return existing
      ? {
          message: `There is already a vault named ${existing}.`,
          name: freeVaultName(typed, names),
        }
      : null;
  };
  // One key per name tried. Sending the same name again (a second click, a
  // retry after a lost answer) repeats the key, so the API makes one vault.
  // Another name is another request and needs another key.
  const [attempt, setAttempt] = useState<{ name: string; key: string } | null>(
    null,
  );

  const picker = useRef<HTMLInputElement>(null);
  // The picked image and the address the tile draws it from.
  const [image, setImage] = useState<{ file: File; url: string } | null>(null);
  // A picked file's address is let go once it is no longer drawn.
  useEffect(
    () => () => {
      if (image) URL.revokeObjectURL(image.url);
    },
    [image],
  );

  const pick = (file: File | undefined) => {
    if (!file) return;
    const refusal = logoFileRefusal(file);
    if (refusal) {
      toast.error(refusal);
      return;
    }
    setImage({ file, url: URL.createObjectURL(file) });
  };

  const close = (next: boolean) => {
    if (createVault.isPending) return;
    if (!next) {
      createVault.reset();
      setAttempt(null);
      setImage(null);
    }
    onOpenChange(next);
  };

  const submit = (name: string) => {
    const mine =
      attempt?.name === name ? attempt : { name, key: newIdempotencyKey() };
    setAttempt(mine);
    createVault
      .mutateAsync({ name, idempotencyKey: mine.key, image: image?.file })
      .then((vault) => {
        setAttempt(null);
        setImage(null);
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
          // A name to start from, selected: typing replaces it.
          initialName={freeVaultName(DEFAULT_VAULT_NAME, names)}
          suggested
          suggest={suggest}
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
            <>
              {/* Beside the button, never inside it: a button holds no
                  control. */}
              <input
                ref={picker}
                type="file"
                accept={LOGO_ACCEPT}
                hidden
                onChange={(event) => {
                  pick(event.target.files?.[0]);
                  // The same file picked again still counts as a pick.
                  event.target.value = "";
                }}
              />
              <button
                type="button"
                aria-label={image ? "Change vault image" : "Add vault image"}
                disabled={createVault.isPending}
                onClick={() => picker.current?.click()}
                className="focus-visible:ring-ring relative block outline-none focus-visible:ring-2 disabled:cursor-progress"
              >
                {/* As tall as the label and the field together. Its
                    letter follows the name typed. */}
                <VaultTile
                  name={name}
                  logoUrl={image?.url}
                  color={color}
                  size="md"
                  data-testid="vault-tile"
                  className="size-16 rounded-none text-3xl font-semibold"
                />
                {/* The way in to its image, always shown: a small plus on
                    the tile's corner. */}
                <span
                  aria-hidden="true"
                  className="bg-card text-foreground absolute -right-1.5 -bottom-1.5 flex size-5 items-center justify-center border"
                >
                  <Plus className="size-3.5" />
                </span>
              </button>
            </>
          )}
        />
      </DialogContent>
    </Dialog>
  );
};

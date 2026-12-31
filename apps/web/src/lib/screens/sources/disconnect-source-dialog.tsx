"use client";

import { useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@onecli/ui/components/alert-dialog";
import { Button } from "@onecli/ui/components/button";
import { PendingLabel } from "@/lib/components/pending-label";
import { useVaultServices } from "@/hooks/use-services";
import { useDisconnectSource } from "@/hooks/use-sources";
import type { VaultSource } from "@/lib/api/v2-sources";
import { sourceName, type SourceProviderId } from "./source-providers";
import { disconnectEffect, disconnectProblem } from "./source-words";

export interface DisconnectSourceDialogProps {
  vaultId: string;
  provider: SourceProviderId;
  /** The connection to remove. */
  source: Pick<VaultSource, "id" | "provider" | "usedBy">;
  /** The button that opens it. The keyboard goes back to it on close. */
  children: React.ReactElement;
}

/**
 * "Disconnect 1Password?", naming the keys that stop working. Their names
 * are the first page of the vault's Services narrowed to this secret
 * manager, read when it opens (the same read as that list). Nothing is
 * sent before the person confirms, and it stays open until the API
 * answers. When the names cannot be read it still says how many keys
 * stop, says the names are missing, and offers to read them again.
 * Once disconnected, the row draws it no more: the row moves the keyboard.
 */
export const DisconnectSourceDialog = ({
  vaultId,
  provider,
  source,
  children,
}: DisconnectSourceDialogProps) => {
  const [open, setOpen] = useState(false);
  // On the press itself, not on the next render (`isPending` waits for
  // one): a second press, or an Escape, in the same instant finds it.
  const sending = useRef(false);
  const disconnect = useDisconnectSource(vaultId);
  const keys = useVaultServices(
    vaultId,
    null,
    { source: provider },
    { enabled: open && source.usedBy > 0 },
  );
  const names = keys.data?.data.map((key) => key.name) ?? null;
  const problem = disconnect.isError
    ? disconnectProblem(provider, disconnect.error)
    : null;

  const close = (next: boolean) => {
    if (sending.current) return;
    if (!next) disconnect.reset();
    setOpen(next);
  };

  const confirm = () => {
    if (sending.current) return;
    sending.current = true;
    disconnect
      .mutateAsync(source)
      .then(() => {
        disconnect.reset();
        setOpen(false);
      })
      // The failure is drawn from `disconnect.error` below.
      .catch(() => undefined)
      .finally(() => {
        sending.current = false;
      });
  };

  return (
    <AlertDialog open={open} onOpenChange={close}>
      <AlertDialogTrigger asChild>{children}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            Disconnect {sourceName(provider)}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {disconnectEffect(
              source.usedBy,
              // A page kept from another list is not these keys.
              keys.isPlaceholderData ? null : names,
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {keys.isError ? (
          <div className="text-muted-foreground flex items-center justify-between gap-3 text-sm">
            <span>Could not list which keys.</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={keys.isFetching}
              onClick={() => void keys.refetch()}
            >
              {keys.isFetching ? "Trying again…" : "Try again"}
            </Button>
          </div>
        ) : null}
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={disconnect.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={disconnect.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a failure shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={disconnect.isPending}
              busy="Disconnecting…"
              idle="Disconnect"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

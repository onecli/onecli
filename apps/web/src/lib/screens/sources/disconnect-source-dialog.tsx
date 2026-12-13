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
import { useUnpairSource } from "@/hooks/use-sources";
import type { SourceProvider } from "@/lib/api/gateway-sources";
import {
  disconnectEffect,
  disconnectTitle,
  unpairProblem,
} from "./source-words";

export interface DisconnectSourceDialogProps {
  vault: { id: string; name: string };
  provider: SourceProvider;
  /** How the pairing is used, as the API says. It words what
   *  disconnecting does. */
  sessionsCanList?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * "Disconnect Bitwarden from Engineering?". Nothing is sent before the
 * person confirms here, and the dialog stays open until the gateway
 * answers.
 */
export const DisconnectSourceDialog = ({
  vault,
  provider,
  sessionsCanList,
  open,
  onOpenChange,
}: DisconnectSourceDialogProps) => {
  const unpair = useUnpairSource(vault.id);
  const problem = unpair.isError ? unpairProblem(provider, unpair.error) : null;

  const close = (next: boolean) => {
    if (unpair.isPending) return;
    if (!next) unpair.reset();
    onOpenChange(next);
  };

  // `isPending` is set at once by `mutate`, and the button is disabled on
  // it: a second click cannot send a second call.
  const confirm = () => {
    if (unpair.isPending) return;
    unpair
      .mutateAsync(provider)
      .then(() => {
        unpair.reset();
        onOpenChange(false);
      })
      // The failure is drawn from `unpair.error` below.
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open} onOpenChange={close}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">
            {disconnectTitle(provider, vault.name)}
          </AlertDialogTitle>
          <AlertDialogDescription className="break-words">
            {disconnectEffect(vault.name, sessionsCanList)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={unpair.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={unpair.isPending}
            onClick={(event) => {
              // Stay open until the gateway answers: a failure shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={unpair.isPending}
              busy="Disconnecting…"
              idle="Disconnect"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

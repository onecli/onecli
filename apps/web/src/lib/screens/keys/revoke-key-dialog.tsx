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
import { useRevokeApiKey } from "@/hooks/use-keys";
import type { Key } from "@/lib/api/v2-keys";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { revokeKeyProblem } from "./key-words";

export interface RevokeKeyDialogProps {
  /** The key to revoke. Kept while the dialog closes. */
  apiKey: Pick<Key, "id" | "name"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes when the dialog has closed. */
  onCloseAutoFocus: (event: Event) => void;
}

/** "Revoke key?", from a row of the keys table. Nothing is sent before
 *  the person confirms here. */
export const RevokeKeyDialog = ({
  apiKey,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: RevokeKeyDialogProps) => {
  const revokeKey = useRevokeApiKey();
  const problem = revokeKey.isError ? revokeKeyProblem(revokeKey.error) : null;

  const close = (next: boolean) => {
    if (revokeKey.isPending) return;
    if (!next) revokeKey.reset();
    onOpenChange(next);
  };

  // `isPending` is set at once by `mutate`, and the button is disabled on
  // it: a second click cannot send a second call.
  const confirm = () => {
    if (!apiKey || revokeKey.isPending) return;
    revokeKey
      .mutateAsync(apiKey.id)
      .then(() => {
        revokeKey.reset();
        onOpenChange(false);
      })
      // The refusal is drawn from `revokeKey.error` below.
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open && apiKey !== null} onOpenChange={close}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">
            Revoke &ldquo;{apiKey?.name}&rdquo;?
          </AlertDialogTitle>
          <AlertDialogDescription>
            Anything using this key stops working at once. This cannot be
            undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={revokeKey.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={revokeKey.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={revokeKey.isPending}
              busy="Revoking…"
              idle="Revoke key"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

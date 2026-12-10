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
import { useDeleteIdentity } from "@/hooks/use-identities";
import type { Identity } from "@/lib/api/v2-identities";
import { PendingLabel } from "@/lib/components/pending-label";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { deleteIdentityProblem, deleteSentence } from "./identity-words";

export interface DeleteIdentityDialogProps {
  /** The identity to delete, or the computer to remove. Kept while the
   *  dialog closes. */
  identity: Pick<Identity, "id" | "kind" | "name" | "liveSessionCount"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes when the dialog has closed. */
  onCloseAutoFocus?: (event: Event) => void;
  /** It is gone. The dialog has already closed. */
  onDeleted?: () => void;
}

/** "Delete <identity>?", or "Remove <computer>?". Nothing is sent before
 *  the person confirms here. */
export const DeleteIdentityDialog = ({
  identity,
  open,
  onOpenChange,
  onCloseAutoFocus,
  onDeleted,
}: DeleteIdentityDialogProps) => {
  const remove = useDeleteIdentity();
  const computer = identity?.kind === "computer";
  const problem =
    remove.isError && identity
      ? deleteIdentityProblem(remove.error, identity)
      : null;

  const close = (next: boolean) => {
    if (!remove.isPending) onOpenChange(next);
  };

  const confirm = () => {
    if (!identity || remove.isPending) return;
    remove
      .mutateAsync({ id: identity.id, kind: identity.kind })
      .then(() => {
        onOpenChange(false);
        onDeleted?.();
      })
      // Shown in the dialog, which stays open.
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open && identity !== null} onOpenChange={close}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          remove.reset();
          onCloseAutoFocus?.(event);
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {computer ? "Remove" : "Delete"} {identity?.name}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {identity ? deleteSentence(identity) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={remove.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={remove.isPending}
              busy={computer ? "Removing…" : "Deleting…"}
              idle={computer ? "Remove computer" : "Delete identity"}
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

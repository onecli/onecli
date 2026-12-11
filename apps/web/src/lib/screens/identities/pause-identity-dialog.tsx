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
import { useChangeIdentity } from "@/hooks/use-identities";
import type { Identity } from "@/lib/api/v2-identities";
import { PendingLabel } from "@/lib/components/pending-label";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { changeIdentityProblem, pauseSentence } from "./identity-words";

export interface PauseIdentityDialogProps {
  /** The identity or computer to pause. Kept while the dialog closes. */
  identity: Pick<Identity, "id" | "kind" | "name" | "liveSessionCount"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes when the dialog has closed. */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * "Pause <name>?". Only a pause is confirmed: turning it on again takes
 * nothing away, so it needs no question.
 */
export const PauseIdentityDialog = ({
  identity,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: PauseIdentityDialogProps) => {
  const pause = useChangeIdentity();
  const problem =
    pause.isError && identity
      ? changeIdentityProblem(pause.error, identity)
      : null;

  const close = (next: boolean) => {
    if (!pause.isPending) onOpenChange(next);
  };

  const confirm = () => {
    if (!identity || pause.isPending) return;
    pause
      .mutateAsync({ identity, change: { paused: true } })
      .then(() => onOpenChange(false))
      // Shown in the dialog, which stays open.
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open && identity !== null} onOpenChange={close}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          pause.reset();
          onCloseAutoFocus?.(event);
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Pause {identity?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {identity ? pauseSentence(identity) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pause.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={pause.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={pause.isPending}
              busy="Pausing…"
              idle="Pause"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

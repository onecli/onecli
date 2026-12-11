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
import { useChangeMachine } from "@/hooks/use-machines";
import type { Machine } from "@/lib/api/v2-machines";
import { PendingLabel } from "@/lib/components/pending-label";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { changeMachineProblem, pauseSentence } from "./machine-words";

export interface PauseMachineDialogProps {
  /** The machine to pause. Kept while the dialog closes. */
  machine: Pick<Machine, "id" | "name" | "liveSessionCount"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes when the dialog has closed. */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * "Pause <name>?". Only a pause is confirmed: turning it on again takes
 * nothing away, so it needs no question.
 */
export const PauseMachineDialog = ({
  machine,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: PauseMachineDialogProps) => {
  const pause = useChangeMachine();
  const problem = pause.isError ? changeMachineProblem(pause.error) : null;

  const close = (next: boolean) => {
    if (!pause.isPending) onOpenChange(next);
  };

  const confirm = () => {
    if (!machine || pause.isPending) return;
    pause
      .mutateAsync({ machineId: machine.id, change: { paused: true } })
      .then(() => onOpenChange(false))
      // Shown in the dialog, which stays open.
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open && machine !== null} onOpenChange={close}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          pause.reset();
          onCloseAutoFocus?.(event);
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Pause {machine?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {machine ? pauseSentence(machine) : null}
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

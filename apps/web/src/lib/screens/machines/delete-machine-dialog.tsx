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
import { useDeleteMachine } from "@/hooks/use-machines";
import type { Machine } from "@/lib/api/v2-machines";
import { PendingLabel } from "@/lib/components/pending-label";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { deleteMachineProblem, deleteSentence } from "./machine-words";

export interface DeleteMachineDialogProps {
  /** The machine to delete. Kept while the dialog closes. */
  machine: Pick<Machine, "id" | "name" | "liveSessionCount"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes when the dialog has closed. */
  onCloseAutoFocus?: (event: Event) => void;
  /** It is gone. The dialog has already closed. */
  onDeleted?: () => void;
}

/** "Delete <machine>?". Nothing is sent before the person confirms
 *  here. */
export const DeleteMachineDialog = ({
  machine,
  open,
  onOpenChange,
  onCloseAutoFocus,
  onDeleted,
}: DeleteMachineDialogProps) => {
  const remove = useDeleteMachine();
  const problem = remove.isError ? deleteMachineProblem(remove.error) : null;

  const close = (next: boolean) => {
    if (!remove.isPending) onOpenChange(next);
  };

  const confirm = () => {
    if (!machine || remove.isPending) return;
    remove
      .mutateAsync(machine.id)
      .then(() => {
        onOpenChange(false);
        onDeleted?.();
      })
      // Shown in the dialog, which stays open.
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open && machine !== null} onOpenChange={close}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          remove.reset();
          onCloseAutoFocus?.(event);
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {machine?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {machine ? deleteSentence(machine) : null}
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
              busy="Deleting…"
              idle="Delete machine"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

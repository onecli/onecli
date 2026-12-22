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
import { RequestIdLine } from "@/lib/components/request-id-line";
import type { ServiceWriteProblem, ScreenWrite } from "./service-writes";

export interface ConfirmWriteDialogProps<TInput> {
  title: string;
  /** What the write does, and to whom. */
  description: string;
  /** The screen's write, and what it is sent. */
  write: ScreenWrite<TInput>;
  input: TInput;
  /** The refusal in words. */
  problemOf: (error: unknown) => ServiceWriteProblem;
  /** The confirm button: its words, idle and while the write runs. */
  action: { idle: string; busy: string; variant: "brand" | "destructive" };
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus?: (event: Event) => void;
  /** The write is done. The dialog has already closed. */
  onDone?: () => void;
}

/**
 * The confirm before a service write that cannot be taken back quietly: a
 * delete, or a change to which vaults have a service. It stays open until
 * the API answers, so a refusal shows here, and it cannot be closed while
 * the write runs.
 */
export const ConfirmWriteDialog = <TInput,>({
  title,
  description,
  write,
  input,
  problemOf,
  action,
  open,
  onOpenChange,
  onCloseAutoFocus,
  onDone,
}: ConfirmWriteDialogProps<TInput>) => {
  const problem = write.isError ? problemOf(write.error) : null;

  const close = (next: boolean) => {
    if (write.isPending) return;
    if (!next) write.reset();
    onOpenChange(next);
  };

  // `isPending` is set at once by the send, and the button is disabled on
  // it: a second click cannot send the write twice.
  const confirm = () => {
    if (write.isPending) return;
    write
      .mutateAsync(input)
      .then(() => {
        write.reset();
        onOpenChange(false);
        onDone?.();
      })
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open} onOpenChange={close}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={write.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant={action.variant}
            disabled={write.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={write.isPending}
              busy={action.busy}
              idle={action.idle}
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

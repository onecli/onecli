"use client";

import { useRef } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { NewSessionSteps, type SessionToRepeat } from "./new-session-steps";

export interface NewSessionDialogProps {
  orgId: string;
  /** The vault the session is on: the one whose page opened the dialog. */
  vault: { id: string; name: string };
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** "Start again": the session that is over, whose name and services
   *  fill the fields. */
  repeat?: SessionToRepeat | null;
  /** The services ticked when it opens, by id. */
  preselected?: readonly string[];
  /** "Start again" while the session that is over is still being read:
   *  the fields wait for it, since they start from its services. */
  waitingForRepeat?: boolean;
  /** Drawn in place of the fields: why the session to repeat could not be
   *  read. */
  repeatProblem?: React.ReactNode;
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * The shell of "New agent session": a dialog, no route. Its steps mount
 * with its content, so closing it drops everything they hold, the token
 * first. While a start is on its way the dialog stays, and while the token
 * is on screen a click beside the dialog does not throw it away.
 */
export const NewSessionDialog = ({
  orgId,
  vault,
  open,
  onOpenChange,
  repeat,
  preselected,
  waitingForRepeat = false,
  repeatProblem,
  onCloseAutoFocus,
}: NewSessionDialogProps) => {
  // Refs, not state: nothing is drawn from them, and the steps below keep
  // their own state through a change of either.
  const pending = useRef(false);
  const tokenShown = useRef(false);

  const close = (next: boolean) => {
    if (pending.current) return;
    if (!next) tokenShown.current = false;
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-lg"
        onCloseAutoFocus={onCloseAutoFocus}
        onInteractOutside={(event) => {
          if (tokenShown.current) event.preventDefault();
        }}
      >
        {repeatProblem || waitingForRepeat ? (
          <>
            <DialogHeader>
              <DialogTitle>Start again</DialogTitle>
              <DialogDescription>
                A new session on {vault.name} with the same services, and a new
                token.
              </DialogDescription>
            </DialogHeader>
            {repeatProblem ?? (
              <div
                className="flex flex-col gap-4"
                aria-busy="true"
                aria-label="Loading the session"
              >
                <Skeleton className="h-9 w-full" />
                <Skeleton className="h-32 w-full" />
                <Skeleton className="h-9 w-full" />
              </div>
            )}
          </>
        ) : (
          <NewSessionSteps
            orgId={orgId}
            vault={vault}
            repeat={repeat}
            preselected={preselected}
            onTokenShown={(shown) => {
              tokenShown.current = shown;
            }}
            onPendingChange={(busy) => {
              pending.current = busy;
            }}
            onDone={() => close(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
};

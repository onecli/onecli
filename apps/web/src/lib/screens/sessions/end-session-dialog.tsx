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
import { starterNote } from "./session-words";
import { useEndSession } from "@/hooks/use-agent-sessions";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { PendingLabel } from "@/lib/components/pending-label";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";

export interface EndSessionDialogProps {
  /** The session to end. Kept while the dialog closes. */
  session: Pick<AgentSessionSummary, "id" | "name" | "startedBy"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes when the dialog has closed. */
  onCloseAutoFocus?: (event: Event) => void;
  /** The session is over. The dialog has already closed. */
  onEnded?: () => void;
}

const problemOf = (error: unknown): string =>
  isNotYours(error)
    ? "This session is no longer here, or you can no longer use its vault."
    : "Could not end the session. Try again.";

/** "End <session>?", from the list or the session's page. */
export const EndSessionDialog = ({
  session,
  open,
  onOpenChange,
  onCloseAutoFocus,
  onEnded,
}: EndSessionDialogProps) => {
  const end = useEndSession();
  const note = session ? starterNote(session.startedBy) : null;

  const close = (next: boolean) => {
    if (!end.isPending) onOpenChange(next);
  };

  const confirm = () => {
    if (!session || end.isPending) return;
    end
      .mutateAsync({ id: session.id })
      .then(() => {
        onOpenChange(false);
        onEnded?.();
      })
      // Shown in the dialog, which stays open.
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open && session !== null} onOpenChange={close}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          end.reset();
          onCloseAutoFocus?.(event);
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>End {session?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Its token stops working at once, and the agent&rsquo;s requests are
            refused. The session stays listed as ended for 30 days. An ended
            session cannot be made active again.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {note ? (
          <p className="text-muted-foreground border p-3 text-sm">{note}</p>
        ) : null}
        {end.isError ? (
          <p role="alert" className="text-destructive text-sm">
            {problemOf(end.error)}
            <RequestIdLine requestId={requestIdOf(end.error)} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={end.isPending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={end.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={end.isPending}
              busy="Ending…"
              idle="End session"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

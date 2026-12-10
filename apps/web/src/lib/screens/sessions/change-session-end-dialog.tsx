"use client";

import { useState } from "react";
import { Button } from "@onecli/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useChangeSessionEnd } from "@/hooks/use-agent-sessions";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { V2ApiError } from "@/lib/api/v2-client";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import {
  currentSessionEnd,
  sessionEndBody,
  sessionEndDayProblem,
} from "./session-ends";
import { SessionEndsField, type SessionEndDraft } from "./session-ends-field";
import { momentOf } from "./session-words";

export interface ChangeSessionEndDialogProps {
  /** The session whose end moves. Kept while the dialog closes. */
  session: Pick<AgentSessionSummary, "id" | "name" | "expiresAt"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}

const refusalWords = (error: unknown): string => {
  if (isNotYours(error))
    return "This session is no longer here, or you can no longer use its vault.";
  if (error instanceof V2ApiError && error.status === 409)
    return "This session is over, so its end cannot move. Start it again instead.";
  if (error instanceof V2ApiError && error.status === 422) return error.message;
  return "Could not move the session's end. Try again.";
};

/**
 * "Change end of <session>": a new end in place of the old one. The same
 * choices as a new session's Ends, and the field starts on the end the
 * session has now, so Save alone changes nothing: an earlier end is the
 * person's own choice, never the dialog's.
 */
export const ChangeSessionEndDialog = ({
  session,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: ChangeSessionEndDialogProps) => {
  const change = useChangeSessionEnd();
  // The person's own choice, once they made one. Until then the field
  // shows the end the session has.
  const [chosen, setChosen] = useState<SessionEndDraft | null>(null);
  const draft = chosen ?? currentSessionEnd(session?.expiresAt ?? null);
  const [checked, setChecked] = useState(false);
  const dayProblem =
    checked && draft.choice === "date" ? sessionEndDayProblem(draft.day) : null;

  const close = (next: boolean) => {
    if (!change.isPending) onOpenChange(next);
  };

  const submit = () => {
    if (!session || change.isPending) return;
    // Nothing chosen: the end stays as it is.
    if (!chosen) return onOpenChange(false);
    setChecked(true);
    const end = sessionEndBody(draft.choice, draft.day);
    if (!end) return;
    change
      .mutateAsync({ id: session.id, end })
      .then(() => onOpenChange(false))
      // Shown in the dialog, which stays open.
      .catch(() => undefined);
  };

  return (
    <Dialog open={open && session !== null} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={(event) => {
          // It has faded out: the next opening starts fresh.
          setChosen(null);
          setChecked(false);
          change.reset();
          onCloseAutoFocus?.(event);
        }}
      >
        <DialogHeader>
          <DialogTitle>Change end of {session?.name}</DialogTitle>
          <DialogDescription>
            {session?.expiresAt
              ? `It ends ${momentOf(session.expiresAt)} now. A new end replaces it.`
              : "It runs until someone ends it now. A new end replaces that."}
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <SessionEndsField
            label="New end"
            value={draft}
            dayProblem={dayProblem}
            disabled={change.isPending}
            onChange={(next) => {
              setChosen(next);
              change.reset();
            }}
          />
          {change.isError ? (
            <p role="alert" className="text-destructive text-sm">
              {refusalWords(change.error)}
              <RequestIdLine requestId={requestIdOf(change.error)} />
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={change.isPending}
              onClick={() => close(false)}
            >
              Cancel
            </Button>
            <Button type="submit" loading={change.isPending}>
              {change.isPending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

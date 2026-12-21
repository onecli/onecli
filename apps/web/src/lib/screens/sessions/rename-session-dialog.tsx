"use client";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useRenameSession } from "@/hooks/use-agent-sessions";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { NameForm } from "@/lib/components/name-form";
import { renameProblem, sessionNameProblem } from "./session-name-rule";

export interface RenameSessionDialogProps {
  /** The session to rename. Kept while the dialog closes. */
  session: Pick<AgentSessionSummary, "id" | "name"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * "Rename session", from a row's menu, as a vault and a service are
 * renamed. The field starts with the name each time the dialog opens (its
 * content is mounted only while open). The same name is no change: nothing
 * is sent. Only a session that is not over is offered it.
 */
export const RenameSessionDialog = ({
  session,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: RenameSessionDialogProps) => {
  const rename = useRenameSession();

  const close = (next: boolean) => {
    if (rename.isPending) return;
    if (!next) rename.reset();
    onOpenChange(next);
  };

  const submit = (name: string) => {
    if (!session) return;
    if (name === session.name) return close(false);
    rename
      .mutateAsync({ id: session.id, name })
      .then(() => {
        rename.reset();
        onOpenChange(false);
      })
      // Shown in the dialog, which stays open.
      .catch(() => undefined);
  };

  return (
    <Dialog open={open && session !== null} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>Rename session</DialogTitle>
          <DialogDescription>
            Only the name changes. The session keeps its token, its services and
            its end.
          </DialogDescription>
        </DialogHeader>
        {session ? (
          <NameForm
            initialName={session.name}
            nameProblem={sessionNameProblem}
            submitLabel="Save"
            pendingLabel="Saving…"
            submitVariant="brand"
            pending={rename.isPending}
            problem={rename.isError ? renameProblem(rename.error) : null}
            onSubmit={submit}
            onEdit={() => rename.reset()}
            onCancel={() => close(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
};

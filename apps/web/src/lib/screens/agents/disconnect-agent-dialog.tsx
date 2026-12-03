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
import { useDisconnectAgent } from "@/hooks/use-connected-agents";
import type { ConnectedAgent } from "@/lib/api/v2-agents";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";

export interface DisconnectAgentDialogProps {
  /** The agent to disconnect. Kept while the dialog closes. */
  agent: Pick<ConnectedAgent, "id" | "name"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes when the dialog has closed. */
  onCloseAutoFocus?: (event: Event) => void;
  /** The agent is gone. The dialog has already closed. */
  onDisconnected?: () => void;
}

const problemOf = (error: unknown): string =>
  isNotYours(error)
    ? "This agent is no longer here, or you can no longer manage it."
    : "Could not disconnect the agent. Try again.";

/** "Disconnect <agent>?", from the Agents tab or the agent's page. */
export const DisconnectAgentDialog = ({
  agent,
  open,
  onOpenChange,
  onCloseAutoFocus,
  onDisconnected,
}: DisconnectAgentDialogProps) => {
  const disconnect = useDisconnectAgent();
  const requestId = disconnect.isError ? requestIdOf(disconnect.error) : null;

  const close = (next: boolean) => {
    if (disconnect.isPending) return;
    if (!next) disconnect.reset();
    onOpenChange(next);
  };

  const confirm = () => {
    if (!agent || disconnect.isPending) return;
    disconnect
      .mutateAsync(agent.id)
      .then(() => {
        disconnect.reset();
        onOpenChange(false);
        onDisconnected?.();
      })
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open && agent !== null} onOpenChange={close}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect {agent?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Its credential stops working at once, and its requests are refused.
            To use it again, connect it again.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {disconnect.isError ? (
          <p role="alert" className="text-destructive text-sm">
            {problemOf(disconnect.error)}
            <RequestIdLine requestId={requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={disconnect.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={disconnect.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={disconnect.isPending}
              busy="Disconnecting…"
              idle="Disconnect"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

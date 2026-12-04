"use client";

import { useState } from "react";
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
import { CheckboxRow } from "@/lib/components/checkbox-row";
import { PendingLabel } from "@/lib/components/pending-label";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { useDisconnectAgent } from "@/hooks/use-connected-agents";
import { useRevokeApiKey } from "@/hooks/use-keys";
import type { ConnectedAgent } from "@/lib/api/v2-agents";
import { isNotFound, isNotYours, requestIdOf } from "@/lib/screens/refusals";

export interface DisconnectAgentDialogProps {
  /**
   * The agent to disconnect. Kept while the dialog closes. An agent made
   * with a key can be connected again by whoever holds that key: the
   * dialog says so, and offers to revoke the key when it is the person's.
   */
  agent: Pick<ConnectedAgent, "id" | "name" | "createdBy"> | null;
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

/** A key's name in quotes, after a space. Nothing when it has none. */
const quoted = (name: string | null): string => (name ? ` “${name}”` : "");

/** Why the key matters: the dialog says it for every agent made with one. */
const CAN_RECONNECT =
  "While that key works, the agent can connect itself again.";

/** "Disconnect <agent>?", from the Agents tab or the agent's page. */
export const DisconnectAgentDialog = ({
  agent,
  open,
  onOpenChange,
  onCloseAutoFocus,
  onDisconnected,
}: DisconnectAgentDialogProps) => {
  const disconnect = useDisconnectAgent();
  const revoke = useRevokeApiKey();
  // null: the person has not chosen, so the key's own default stands.
  const [chosen, setChosen] = useState<boolean | null>(null);
  // The key went, then the disconnect failed: a retry does not ask again.
  const [keyRevoked, setKeyRevoked] = useState(false);

  const madeBy = agent?.createdBy?.via === "key" ? agent.createdBy : null;
  const yourKey = madeBy?.yourKey ?? null;
  // Only a key of the person's own that still works is theirs to revoke
  // here. One that has stopped can connect nothing: the dialog says nothing.
  const offered = yourKey?.live ? yourKey : null;
  // A login key is held where the agent runs, so it goes with the agent
  // unless the person says otherwise. Another key may run other things:
  // it stays unless they ask.
  const alsoRevoke = offered !== null && (chosen ?? offered.login);
  // What else stops with the key: the agent that signed in with a login
  // key, or whatever else uses any other key.
  const alsoStops = offered?.login
    ? "The agent that signed in with it is signed out too."
    : "Anything else using it stops working too.";

  const pending = disconnect.isPending || revoke.isPending;
  const requestId = revoke.isError
    ? requestIdOf(revoke.error)
    : disconnect.isError
      ? requestIdOf(disconnect.error)
      : null;

  const forget = () => {
    disconnect.reset();
    revoke.reset();
    setChosen(null);
    setKeyRevoked(false);
  };

  const close = (next: boolean) => {
    if (!pending) onOpenChange(next);
  };

  const revokeKey = (id: string) =>
    revoke.mutateAsync(id).catch((error: unknown) => {
      // Revoked in Settings or another tab since this list was read: the
      // key is off, which is what the person asked for.
      if (!isNotFound(error)) throw error;
      revoke.reset();
    });

  const confirm = async () => {
    if (!agent || pending) return;
    let revokedNow = false;
    try {
      // The key first: with the agent gone and its key still working, the
      // key's holder could connect it again before the key stops.
      if (offered && alsoRevoke && !keyRevoked) {
        await revokeKey(offered.id);
        revokedNow = true;
      }
      await disconnect.mutateAsync(agent.id);
    } catch {
      // Shown in the dialog, which stays open.
      if (revokedNow) setKeyRevoked(true);
      return;
    }
    onOpenChange(false);
    onDisconnected?.();
  };

  return (
    <AlertDialog open={open && agent !== null} onOpenChange={close}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          // It has faded out: the next opening starts fresh, and this one
          // kept the person's choice on screen while it went.
          forget();
          onCloseAutoFocus?.(event);
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect {agent?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Its credential stops working at once, and its requests are refused.
            To use it again, connect it again.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {/* Nothing for a key of the person's own that has stopped. */}
        {madeBy && !keyRevoked && (offered || !yourKey) ? (
          // A panel of its own: set apart from the question above, which
          // is centred on a phone.
          <div className="border p-3">
            {offered ? (
              <CheckboxRow
                label={`Also revoke its key${quoted(madeBy.keyName)}`}
                line={`${CAN_RECONNECT} ${alsoStops}`}
                checked={alsoRevoke}
                onCheckedChange={setChosen}
                disabled={pending}
              />
            ) : (
              <p className="text-muted-foreground text-sm">
                It was connected with{" "}
                {madeBy.person ? `${madeBy.person}'s key` : "a key"}
                {quoted(madeBy.keyName)}. {CAN_RECONNECT}
              </p>
            )}
          </div>
        ) : null}
        {revoke.isError ? (
          <p role="alert" className="text-destructive text-sm">
            Could not revoke the key, so nothing was changed. Try again.
            <RequestIdLine requestId={requestId} />
          </p>
        ) : disconnect.isError ? (
          <p role="alert" className="text-destructive text-sm">
            {keyRevoked ? "The key is revoked. " : ""}
            {problemOf(disconnect.error)}
            <RequestIdLine requestId={requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              void confirm();
            }}
          >
            <PendingLabel
              pending={pending}
              busy="Disconnecting…"
              idle="Disconnect"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

"use client";

import { useAgentSession } from "@/hooks/use-agent-sessions";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { NewSessionDialog } from "./new-session-dialog";

export interface StartAgainDialogProps {
  orgId: string;
  /** The session that is over. Kept while the dialog closes. */
  session: Pick<AgentSessionSummary, "id" | "vaultId" | "vault">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * "Start again", from a list's row: the New agent session dialog, filled
 * with the name and the services of a session that is over. The API has no
 * restart: a new session is made, with a new token. A list's row counts
 * the services and does not name them, so the session is read first.
 */
export const StartAgainDialog = ({
  orgId,
  session,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: StartAgainDialogProps) => {
  const full = useAgentSession(session.id);
  // The list's row stands in while the read is on its way, with no
  // services: the fields must wait for the real answer.
  const ready = full.data !== undefined && !full.isPlaceholderData;
  return (
    <NewSessionDialog
      orgId={orgId}
      vault={{ id: session.vaultId, name: session.vault.name }}
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      repeat={ready ? full.data : null}
      waitingForRepeat={!ready}
      repeatProblem={
        full.isError ? (
          <ScreenError
            title="Could not load this session"
            requestId={requestIdOf(full.error)}
            onRetry={() => void full.refetch()}
            retrying={full.isFetching}
          />
        ) : undefined
      }
    />
  );
};

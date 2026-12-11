"use client";

import { useRenameSession } from "@/hooks/use-agent-sessions";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import { V2ApiError } from "@/lib/api/v2-client";
import { InlineTextEditor } from "@/lib/components/inline-text-editor";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import {
  SESSION_NAME_MAX,
  SESSION_NAME_TAKEN,
  isSessionNameTaken,
  sessionNameProblem,
} from "./session-name-rule";
import { isNotOver } from "./session-words";

export interface SessionNameEditorProps {
  session: Pick<AgentSession, "id" | "name" | "status">;
}

const refusalWords = (error: unknown): string => {
  if (isNotYours(error))
    return "This session is no longer here, or you can no longer use its vault.";
  if (isSessionNameTaken(error)) return SESSION_NAME_TAKEN;
  if (error instanceof V2ApiError && error.status === 409)
    return "This session is over, so its name cannot change.";
  if (error instanceof V2ApiError && error.status === 422) return error.message;
  return "Could not rename the session. Try again.";
};

/**
 * A session's name as its panel's heading, renamed in place. Only a
 * session that is not over can be renamed, so one that is over shows the
 * heading alone. While the field is open, the panel's own title still
 * names it for a screen reader.
 */
export const SessionNameEditor = ({ session }: SessionNameEditorProps) => {
  const rename = useRenameSession();
  return (
    <InlineTextEditor
      value={session.name}
      canEdit={isNotOver(session)}
      editLabel={`Rename ${session.name}`}
      fieldLabel="Session name"
      saveLabel="Save name"
      maxLength={SESSION_NAME_MAX}
      problemOf={sessionNameProblem}
      onSave={(name) => rename.mutateAsync({ id: session.id, name })}
      pending={rename.isPending}
      problem={
        rename.isError
          ? {
              message: refusalWords(rename.error),
              requestId: requestIdOf(rename.error),
            }
          : null
      }
      onReset={rename.reset}
    >
      <h3 className="min-w-0 text-xl font-semibold tracking-tight break-words">
        {session.name}
      </h3>
    </InlineTextEditor>
  );
};

import { agentSessionPerson } from "./agent-session-auth";
import type { AgentSessionPrincipal } from "./agent-session-auth";
import { ServiceError } from "./errors";
import { heldCallsWaiting, newestHeldFirst } from "./vault-approvals-service";

/**
 * The calls of one agent session that the gateway holds for a person's
 * answer, read with the session's own token. `onecli exec` asks this while
 * its command runs, so it can tell the person a call waits on them.
 *
 * The same read as the person's list (`heldCallsWaiting`): the gateway's
 * door, this vault's rows, and only the ones that still stand. Then only
 * the rows of the calling session. The organization, the vault and the
 * session come from the checked token and from nowhere else.
 *
 * Only what the session sent itself is answered: the method, the host and
 * the path of its own call, and when it was held and runs out. Never the
 * gateway's summary, its rule, its service, or another session's call.
 */

export interface SessionHeldCall {
  id: string;
  method: string;
  host: string;
  path: string;
  createdAt: string | null;
  expiresAt: string | null;
}

/**
 * The session's held calls, newest first. The door is asked in a person's
 * name: the session's starter, or the person of the device that started
 * it. A session a machine identity started has no person, so it is
 * `CONFLICT` and the gateway is not asked.
 */
export const listAgentSessionHeldCalls = async (
  principal: AgentSessionPrincipal,
): Promise<SessionHeldCall[]> => {
  const { sessionId, organizationId, vaultId } = principal;
  const person = await agentSessionPerson(principal);
  if (person.by === "itself") {
    throw new ServiceError(
      "CONFLICT",
      "A machine started this agent session: the calls it has waiting cannot be read with its token.",
    );
  }
  // The token worked a moment ago, so this is a session that stopped since.
  if (person.by === "none") {
    throw new ServiceError("NOT_FOUND", "This agent session is gone.");
  }
  const waiting = await heldCallsWaiting({
    userId: person.userId,
    organizationId,
    vaultId,
  });
  return (
    waiting
      // A row that names no session is nobody's here.
      .filter((row) => row.session?.id === sessionId)
      // Field by field: nothing else of the gateway's row reaches an agent.
      .map((row) => ({
        id: row.id,
        method: row.method ?? "",
        host: row.host ?? "",
        path: row.path ?? "",
        createdAt: row.createdAt ?? null,
        expiresAt: row.expiresAt ?? null,
      }))
      .sort(newestHeldFirst)
  );
};

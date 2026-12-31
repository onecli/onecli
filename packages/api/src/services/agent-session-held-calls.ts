import type { AgentSessionPrincipal } from "./agent-session-auth";
import { ServiceError } from "./errors";
import {
  cancelApprovalAtGateway,
  GatewayRefusedSessionError,
  listSessionApprovalsAtGateway,
  readApprovalOutcomeAtGateway,
  requireGatewayDoor,
  type ApprovalSession,
  type GatewayApprovalOutcome,
  type GatewayPendingApproval,
} from "./gateway-approvals";
import {
  callsThatStand,
  GatewayUnavailableError,
  newestHeldFirst,
} from "./vault-approvals-service";

/**
 * The calls of one agent session that need a person's answer, read and
 * cancelled with the session's own token: the ones that wait, the outcome
 * of one, and taking one back.
 *
 * Every call goes to the gateway in the session's own name, so a session a
 * machine started works as one a person started does. The organization,
 * the vault and the session come from the checked token and from nowhere
 * else. The gateway answers for that session only: a call of another
 * session reads as no call at all.
 *
 * Only what the session sent itself is answered, and what came back for
 * it: the method, the host and the path of its own call, its times, how it
 * stands and its own answer. Never the gateway's summary, its rule, its
 * service, or another session's call.
 */

export interface SessionHeldCall {
  id: string;
  method: string;
  host: string;
  path: string;
  createdAt: string | null;
  expiresAt: string | null;
  kept: boolean;
  commandOnly: boolean;
  /** The call came from a command (`onecli exec`). Never the command. */
  hasCommand: boolean;
  state: GatewayPendingApproval["state"];
}

const sessionAt = (principal: AgentSessionPrincipal): ApprovalSession => ({
  workspaceId: principal.vaultId,
  sessionId: principal.sessionId,
});

/**
 * One call to the gateway for the session. A gateway that did not answer
 * is `GatewayUnavailableError`: never "nothing waits". A session the
 * gateway finds no longer live stopped since its token was checked.
 */
const atGateway = async <T>(call: () => Promise<T>): Promise<T> => {
  // Outside the catch below: no door is not "the gateway did not answer".
  requireGatewayDoor();
  try {
    return await call();
  } catch (err) {
    if (err instanceof GatewayRefusedSessionError) {
      throw new ServiceError("NOT_FOUND", "This agent session is gone.");
    }
    throw new GatewayUnavailableError();
  }
};

const noSuchCall = () =>
  new ServiceError("NOT_FOUND", "No such call of this agent session.");

/** The session's calls that wait for a person, newest first. */
export const listAgentSessionHeldCalls = async (
  principal: AgentSessionPrincipal,
): Promise<SessionHeldCall[]> => {
  const { sessionId, organizationId, vaultId } = principal;
  const rows = await atGateway(() =>
    listSessionApprovalsAtGateway(sessionAt(principal)),
  );
  const waiting = await callsThatStand(
    { organizationId, vaultId },
    // The gateway answers the named session only. A row that names another,
    // or none, is dropped.
    rows.filter((row) => row.session?.id === sessionId),
  );
  return (
    waiting
      // Field by field: nothing else of the gateway's row reaches an agent.
      .map((row) => ({
        id: row.id,
        method: row.method ?? "",
        host: row.host ?? "",
        path: row.path ?? "",
        createdAt: row.createdAt ?? null,
        expiresAt: row.expiresAt ?? null,
        kept: row.kept,
        commandOnly: row.commandOnly,
        hasCommand: row.command != null,
        state: row.state,
      }))
      .sort(newestHeldFirst)
  );
};

/**
 * One call of the session with its outcome, held open up to `waitSeconds`
 * while it waits or is being sent. `NOT_FOUND` when the session has no
 * such call: it never was, it is another session's, or its record ran out.
 */
export const readAgentSessionCallOutcome = async (
  principal: AgentSessionPrincipal,
  approvalId: string,
  waitSeconds: number,
): Promise<GatewayApprovalOutcome> => {
  const outcome = await atGateway(() =>
    readApprovalOutcomeAtGateway({
      ...sessionAt(principal),
      approvalId,
      waitSeconds,
    }),
  );
  // The gateway answers the call that was asked for and no other.
  if (!outcome || outcome.id !== approvalId) throw noSuchCall();
  return outcome;
};

/**
 * Cancels one waiting kept call of the session, so nothing is sent, or
 * drops the kept answer of a read that is read again, so the same call
 * sent again is a new call. Doing either a second time succeeds again.
 * `CONFLICT` when the call is being sent, or settled another way.
 *
 * The gateway writes the audit row of a cancel, in the one place a waiting
 * kept call is cancelled (this door, and a call that names the one it
 * replaces), before the call reads as cancelled. So no row is written
 * here, and a gateway that could not record the cancel did not cancel: it
 * is unavailable. A drop writes no row, like a read of an outcome: it
 * changes only what the session's own next identical call reads, and
 * nothing a person sees or decides. A drop the gateway could not save is
 * no drop, and is unavailable too.
 */
export const cancelAgentSessionCall = async (
  principal: AgentSessionPrincipal,
  approvalId: string,
): Promise<void> => {
  const result = await atGateway(() =>
    cancelApprovalAtGateway({ ...sessionAt(principal), approvalId }),
  );
  if (result === "not_found") throw noSuchCall();
  if (result === "settled") {
    throw new ServiceError(
      "CONFLICT",
      "This call is being sent, or was already answered, denied or ran out. It cannot be cancelled, and it has no kept answer to drop.",
    );
  }
};

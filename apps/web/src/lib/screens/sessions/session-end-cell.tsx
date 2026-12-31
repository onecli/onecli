import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { ExactTimeTip } from "@/lib/components/exact-time-tip";
import { endsLabel, isNotOver, sessionEndedAt } from "./session-words";

export interface SessionEndCellProps {
  session: Pick<AgentSessionSummary, "status" | "expiresAt" | "endedAt">;
  /** Given so a list reads one clock for all its rows, and a test can fix
   *  it. */
  now?: number;
}

/**
 * The Expires column's cell: when a session stops or stopped, from now
 * ("in 4 days", "6 days ago"), with the exact time on hover and on focus.
 * A session with no end says "Until ended" and has no time to show.
 */
export const SessionEndCell = ({ session, now }: SessionEndCellProps) => {
  const at = isNotOver(session) ? session.expiresAt : sessionEndedAt(session);
  const label = endsLabel(session, now);
  if (!at) return <>{label}</>;
  return <ExactTimeTip iso={at}>{label}</ExactTimeTip>;
};

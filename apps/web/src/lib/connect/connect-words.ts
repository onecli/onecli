import type { ConnectSession } from "@/lib/api/connect-session";
import { pausedSentence } from "@/lib/screens/sessions/session-words";
import type { OfferedService } from "./asking-session";

/** What a connect ends on once nothing is left for the person to do here. */
export const CLOSE_AND_TELL = "You can close this tab and tell your agent.";

/** What keeps the agent from a service its session has: the session is
 *  paused, or the service's permission gives a session nothing. Null when
 *  nothing does. */
export const heldBackBy = (
  session: Pick<ConnectSession, "status" | "startedBy">,
  service: Pick<OfferedService, "nothing">,
): string | null =>
  session.status === "paused"
    ? pausedSentence(session.startedBy)
    : service.nothing;

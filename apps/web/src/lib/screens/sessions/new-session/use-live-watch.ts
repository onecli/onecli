"use client";

import { useSessionArrival } from "@/hooks/use-agent-sessions";
import { useFirstCall } from "@/hooks/use-v2-activity";
import { useWatchWindow } from "@/hooks/use-watch-window";
import { livePhase, type ArrivalMatch, type LivePhase } from "./session-watch";

export interface LiveWatch {
  phase: LivePhase;
  /** The session, once it is known. */
  sessionId: string | null;
  /** The first service a credential was added for. */
  serviceId: string | null;
}

/**
 * The live bar for a session an agent starts outside the dashboard: it
 * waits for the session, then for its first call with a credential. It
 * asks only while the dialog watches (`useWatchWindow`).
 */
export const useArrivalWatch = (
  vaultId: string,
  match: ArrivalMatch,
): LiveWatch => {
  const watching = useWatchWindow();
  const arrival = useSessionArrival(vaultId, match, watching);
  const sessionId = arrival.data?.id ?? null;
  const call = useFirstCall(sessionId, watching);
  const serviceId = call.data?.serviceId ?? null;
  return {
    phase: livePhase({
      connected: sessionId !== null,
      credited: serviceId !== null,
      watching,
    }),
    sessionId,
    serviceId,
  };
};

/** The live bar for a session the dialog started: it is connected at its
 *  first call, and works at its first call with a credential. */
export const useSessionWatch = (sessionId: string): LiveWatch => {
  const watching = useWatchWindow();
  const call = useFirstCall(sessionId, watching);
  const serviceId = call.data?.serviceId ?? null;
  return {
    phase: livePhase({
      connected: call.data?.called === true,
      credited: serviceId !== null,
      watching,
    }),
    sessionId,
    serviceId,
  };
};

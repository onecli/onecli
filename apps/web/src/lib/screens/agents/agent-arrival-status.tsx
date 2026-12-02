import { Check } from "lucide-react";
import type { NextAgentArrival } from "@/hooks/use-connected-agents";
import { WaitingForAgent } from "./waiting-for-agent";

/**
 * What became of the new agent once the prompt was copied: the wait, the
 * agent that connected, or the end of the wait. Mounted with the dialog
 * and empty until the copy, so what it says later is announced.
 */
export const AgentArrivalStatus = ({
  arrival,
}: {
  arrival: NextAgentArrival;
}) => (
  <p
    role="status"
    aria-atomic="true"
    className="flex min-h-5 items-center gap-2 text-[13px]"
  >
    {!arrival.started ? null : arrival.agent ? (
      <>
        <Check aria-hidden="true" className="text-brand-ink size-4 shrink-0" />
        <span className="min-w-0 break-words">
          <span className="font-medium">{arrival.agent.name}</span> connected.
        </span>
      </>
    ) : arrival.timedOut ? (
      <span className="text-muted-foreground">
        No new agent after 10 minutes. Check that your agent ran the prompt.
      </span>
    ) : arrival.isError ? (
      <span className="text-muted-foreground">
        Could not check for the new agent. It shows on the vault once it
        connects.
      </span>
    ) : (
      <WaitingForAgent>Waiting for the new agent to connect.</WaitingForAgent>
    )}
  </p>
);

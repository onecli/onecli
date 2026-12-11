import Link from "next/link";
import { cn } from "@onecli/ui/lib/utils";
import type { AgentSessionStartedBy } from "@/lib/api/v2-agent-sessions";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { machinePath } from "@/lib/navigation";
import { startedByLabel, starterMachineId } from "./session-words";

export interface StartedByProps {
  orgId: string;
  /** The session's vault: a vault's machine is on the same one. */
  vaultId: string;
  startedBy: AgentSessionStartedBy;
}

/**
 * Who or what started a session, in words. A vault's machine that is
 * still there is a link to its page. The name is drawn as text: a
 * machine's name is what a person typed.
 */
export const StartedBy = ({ orgId, vaultId, startedBy }: StartedByProps) => {
  const label = startedByLabel(startedBy);
  const machineId = starterMachineId(startedBy);
  return machineId === null ? (
    label
  ) : (
    <Link
      href={machinePath(orgId, vaultId, machineId)}
      className={cn(TEXT_LINK_CLASS, "text-foreground underline-offset-4")}
    >
      {label}
    </Link>
  );
};

import Link from "next/link";
import { cn } from "@onecli/ui/lib/utils";
import type { AgentSessionStartedBy } from "@/lib/api/v2-agent-sessions";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { machinePath } from "@/lib/navigation";
import { starterLabel, starterMachineId } from "./session-words";

export interface StartedByProps {
  orgId: string;
  /** The session's vault: a vault's machine is on the same one. */
  vaultId: string;
  startedBy: AgentSessionStartedBy;
}

/**
 * A session's Started by fact. A person's device is the person, with the
 * device under them as a date has its time: a session is often named after
 * the device, so the person is what the fact adds. A vault's machine that
 * is still there is a link to its page. Anything else is `starterLabel`'s
 * words. Every name is drawn as text: it is what a person typed.
 */
export const StartedBy = ({ orgId, vaultId, startedBy }: StartedByProps) => {
  const { identity, person } = startedBy;
  if (identity?.kind === "device" && person)
    return (
      <span className="flex flex-col">
        <span>{person}</span>
        <span className="text-muted-foreground text-xs">
          {identity.name}
          {identity.deleted ? ", deleted" : ""}
        </span>
      </span>
    );
  const label = starterLabel(startedBy);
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

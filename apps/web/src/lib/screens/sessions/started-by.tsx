import Link from "next/link";
import { cn } from "@onecli/ui/lib/utils";
import type { AgentSessionStartedBy } from "@/lib/api/v2-agent-sessions";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { identityPath } from "@/lib/navigation";
import { startedByLabel, starterIdentityId } from "./session-words";

export interface StartedByProps {
  orgId: string;
  /** The session's vault: a vault's identity is on the same one. */
  vaultId: string;
  startedBy: AgentSessionStartedBy;
}

/**
 * Who or what started a session, in words. A vault's identity that is
 * still there is a link to its page. The name is drawn as text: an
 * identity's name is what a person typed.
 */
export const StartedBy = ({ orgId, vaultId, startedBy }: StartedByProps) => {
  const label = startedByLabel(startedBy);
  const identityId = starterIdentityId(startedBy);
  return identityId === null ? (
    label
  ) : (
    <Link
      href={identityPath(orgId, vaultId, identityId)}
      className={cn(TEXT_LINK_CLASS, "text-foreground underline-offset-4")}
    >
      {label}
    </Link>
  );
};

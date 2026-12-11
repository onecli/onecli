import { Badge } from "@onecli/ui/components/badge";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { SESSION_STATUS_WORDS } from "./session-words";

const VARIANT = {
  live: "allow",
  paused: "ask",
  expired: "secondary",
  ended: "secondary",
} as const satisfies Record<
  AgentSessionSummary["status"],
  React.ComponentProps<typeof Badge>["variant"]
>;

export interface SessionStatusBadgeProps extends Omit<
  React.ComponentProps<typeof Badge>,
  "variant" | "children"
> {
  status: AgentSessionSummary["status"];
}

/** A session's state as a badge: Active in green, Paused in amber, and
 *  Expired or Ended in grey. The list's rows and the panel draw this one. */
export const SessionStatusBadge = ({
  status,
  ...props
}: SessionStatusBadgeProps) => (
  <Badge variant={VARIANT[status]} {...props}>
    {SESSION_STATUS_WORDS[status]}
  </Badge>
);

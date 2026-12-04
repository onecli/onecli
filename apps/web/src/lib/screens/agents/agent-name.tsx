import Link from "next/link";
import { cn } from "@onecli/ui/lib/utils";
import type { ConnectedAgent } from "@/lib/api/v2-agents";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { AgentTile } from "./agent-tile";
import { kindLabel } from "./agent-words";

export interface AgentNameProps {
  agent: Pick<ConnectedAgent, "name" | "kind" | "status">;
  /** The agent's page. */
  href: string;
  /** More lines under the name's own, such as its vault where a list has
   *  no room for that column. */
  children?: React.ReactNode;
}

/** The line under an agent's name: which agent it is, and whether its
 *  credential expired. Empty when neither is known. */
export const agentNameLine = (
  agent: Pick<ConnectedAgent, "kind" | "status">,
): string =>
  [
    agent.kind ? kindLabel(agent.kind) : null,
    agent.status === "expired" ? "Credential expired" : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");

/**
 * An agent in a list's row, shaped like an item's (`ItemName`): its tile,
 * its name, and on the line under, which agent it is. A long name wraps to
 * two lines, its full text on hover. The tile gives way on a phone, where
 * the name needs the room more.
 */
export const AgentName = ({ agent, href, children }: AgentNameProps) => {
  const line = agentNameLine(agent);
  return (
    <div className="flex min-w-0 items-center gap-3">
      <AgentTile kind={agent.kind} className="hidden sm:flex" />
      <div className="flex min-w-0 flex-col gap-0.5 whitespace-normal">
        <Link
          href={href}
          className={cn(
            TEXT_LINK_CLASS,
            "line-clamp-2 min-w-0 text-sm font-medium break-words",
          )}
          title={agent.name}
        >
          {agent.name}
        </Link>
        {line ? (
          <span className="text-muted-foreground truncate text-xs">{line}</span>
        ) : null}
        {children}
      </div>
    </div>
  );
};

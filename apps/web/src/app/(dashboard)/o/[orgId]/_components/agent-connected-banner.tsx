"use client";

import { useRef } from "react";
import Link from "next/link";
import { CircleCheck, X } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import { useNewAgents } from "@/hooks/use-connected-agents";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { agentsPath, connectedAgentPath, vaultPath } from "@/lib/navigation";
import { AgentTile } from "@/lib/screens/agents/agent-tile";
import { agentSummary } from "@/lib/screens/agents/agent-words";

export interface AgentConnectedBannerProps {
  orgId: string;
}

/** The banner names this many agents, then counts the rest. */
export const NAMED_AGENTS = 3;

/** Where this browser keeps when the newest agent the person closed the
 *  banner for was made, one per organization. */
export const closedKey = (orgId: string): string =>
  `onecli:agents-banner-closed:${orgId}`;

const CHIP =
  "focus-visible:ring-ring inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md font-medium outline-none focus-visible:ring-2";

/**
 * "Agent connected", above every screen of the organization: the agents
 * the person connected in the last 24 hours, newest first. It names three,
 * each a link to its agent, and counts the rest: a link to their vault when
 * they share one, else to Agents, newest first there too. Closing it hides
 * the agents it showed, in this
 * browser. A newer agent brings it back, with only the newer ones. The
 * status region stays in the page, so an agent that arrives while it is
 * open is announced, and closing leaves the focus there: the next Tab goes
 * on into the page, not back to its top.
 */
export const AgentConnectedBanner = ({ orgId }: AgentConnectedBannerProps) => {
  const region = useRef<HTMLDivElement>(null);
  const [closedAt, close] = useLocalStorage(closedKey(orgId));
  const page = useNewAgents(closedAt).data;
  const agents = page?.data ?? [];
  const newest = agents[0];
  // More than one page: the count is a floor.
  const more = Boolean(page?.nextCursor);
  const rest = agents.length - NAMED_AGENTS;
  const oneVault =
    !more && agents.every((agent) => agent.vaultId === newest?.vaultId);

  return (
    <div ref={region} role="status" tabIndex={-1} className="outline-none">
      {newest ? (
        <div className="border-allow/30 bg-allow-wash mb-6 flex items-start gap-3 rounded-none border py-3 pr-2 pl-4 text-[14px] motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 motion-safe:duration-200 motion-safe:ease-out">
          <CircleCheck
            className="text-allow mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <p className="text-foreground font-semibold">
              {agents.length === 1
                ? "Agent connected"
                : `${agents.length}${more ? "+" : ""} agents connected`}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
              {agents.slice(0, NAMED_AGENTS).map((agent) => (
                <Link
                  key={agent.id}
                  href={connectedAgentPath(orgId, agent.id)}
                  title={agent.name}
                  className={cn(
                    CHIP,
                    "bg-background hover:bg-muted border px-2 py-0.5 transition-colors",
                  )}
                >
                  <AgentTile kind={agent.kind} className="size-4" />
                  <span className="truncate">{agent.name}</span>
                </Link>
              ))}
              {agents.length === 1 ? (
                <span className="text-muted-foreground">
                  {agentSummary(newest)}
                </span>
              ) : null}
              {rest > 0 ? (
                <Link
                  href={
                    oneVault
                      ? vaultPath(orgId, newest.vaultId, "agents")
                      : agentsPath(orgId)
                  }
                  className={cn(CHIP, "underline-offset-4 hover:underline")}
                >
                  and {more ? "more" : `${rest} more`}
                </Link>
              ) : null}
            </div>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-foreground -my-1 shrink-0"
            aria-label="Dismiss"
            onClick={() => {
              close(newest.createdAt);
              region.current?.focus();
            }}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      ) : null}
    </div>
  );
};

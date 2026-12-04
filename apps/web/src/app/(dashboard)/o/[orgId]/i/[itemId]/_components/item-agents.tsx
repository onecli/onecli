"use client";

import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";
import { useVaultAgents } from "@/hooks/use-connected-agents";
import type { Item } from "@/lib/api/v2-items";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { connectedAgentPath, vaultPath } from "@/lib/navigation";
import { AgentName } from "@/lib/screens/agents/agent-name";
import { AgentNameSkeleton } from "@/lib/screens/agents/agent-name-skeleton";
import { lastRequest } from "@/lib/screens/agents/agent-words";
import { PermissionSummary } from "@/lib/screens/items/permission-summary";
import { requestIdOf } from "@/lib/screens/refusals";

export interface ItemAgentsProps {
  orgId: string;
  item: Pick<Item, "vaultId" | "permissionSummary">;
  /** The time "Last request" is measured from. Now, unless a test pins it. */
  now?: number;
}

/** How many agents the item page lists before it points to the vault. */
export const ITEM_AGENTS_SHOWN = 10;

const SKELETON_ROWS = [0, 1];

/**
 * "Agents using it": the agents connected to the item's vault. Every agent
 * on a vault may use each of its items, by the same permission, so each
 * row says the same "May do". Its first page only, then a link to the
 * vault's Agents tab for the rest.
 */
export const ItemAgents = ({ orgId, item, now }: ItemAgentsProps) => {
  const agents = useVaultAgents(item.vaultId, "", null);
  const rows = agents.data?.data.slice(0, ITEM_AGENTS_SHOWN);
  const more =
    agents.data !== undefined &&
    (agents.data.data.length > ITEM_AGENTS_SHOWN ||
      agents.data.nextCursor !== null);
  const agentsTab = vaultPath(orgId, item.vaultId, "agents");

  return (
    <section
      aria-labelledby="item-agents"
      aria-busy={agents.isPending}
      className="flex w-full max-w-2xl flex-col gap-2"
    >
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="item-agents" className="text-sm font-medium">
          Agents using it
        </h2>
        <p className="text-muted-foreground text-sm">
          Manage sets what they may do
        </p>
      </div>
      {agents.isError ? (
        <div
          role="alert"
          className="bg-card flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4 text-sm"
        >
          <span>
            Could not load the agents.
            {requestIdOf(agents.error) ? (
              <span className="text-muted-foreground">
                {" "}
                Request {requestIdOf(agents.error)}
              </span>
            ) : null}
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void agents.refetch()}
            disabled={agents.isFetching}
          >
            Try again
          </Button>
        </div>
      ) : rows !== undefined && rows.length === 0 ? (
        <div className="bg-card text-muted-foreground flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4 text-sm">
          <span>No agent is connected to this vault yet.</span>
          <Button asChild variant="outline" size="sm">
            <Link href={agentsTab}>Connect an agent</Link>
          </Button>
        </div>
      ) : (
        <div className="bg-card overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Agent</TableHead>
                <TableHead className="hidden sm:table-cell">May do</TableHead>
                <TableHead className="w-36 text-right">Last request</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows === undefined
                ? SKELETON_ROWS.map((row) => (
                    // A real row's shape: the name with its tile and line,
                    // what it may do, its last request.
                    <TableRow key={row} aria-hidden="true">
                      <TableCell>
                        <AgentNameSkeleton />
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">
                        <Skeleton className="h-5 w-32 rounded-md" />
                      </TableCell>
                      <TableCell>
                        <Skeleton className="ml-auto h-4 w-20" />
                      </TableCell>
                    </TableRow>
                  ))
                : rows.map((agent) => (
                    <TableRow key={agent.id}>
                      <TableCell className="max-w-0">
                        <AgentName
                          agent={agent}
                          href={connectedAgentPath(orgId, agent.id)}
                        />
                      </TableCell>
                      <TableCell className="hidden max-w-0 sm:table-cell">
                        <PermissionSummary summary={item.permissionSummary} />
                      </TableCell>
                      <TableCell className="text-muted-foreground text-right">
                        {lastRequest(agent, now)}
                      </TableCell>
                    </TableRow>
                  ))}
            </TableBody>
          </Table>
          {rows === undefined ? (
            <span className="sr-only">Loading agents</span>
          ) : null}
        </div>
      )}
      {more ? (
        <Link
          href={agentsTab}
          className={cn(
            TEXT_LINK_CLASS,
            "text-brand-ink self-start text-sm font-medium",
          )}
        >
          See every agent in the vault
        </Link>
      ) : null}
    </section>
  );
};

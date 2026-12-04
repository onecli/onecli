"use client";

import Link from "next/link";
import { Unplug } from "lucide-react";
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
import { useVaultIntent } from "@/hooks/use-vault-intent";
import type { ConnectedAgent } from "@/lib/api/v2-agents";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { connectedAgentPath, vaultPath } from "@/lib/navigation";
import {
  createdByLabel,
  dayOf,
  lastRequest,
  momentOf,
  whereItRuns,
} from "@/lib/screens/agents/agent-words";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import { AgentName } from "./agent-name";
import { AgentNameSkeleton } from "./agent-name-skeleton";

export interface AgentsTableProps {
  orgId: string;
  /** The page's rows. `undefined` while the first answer is on its way. */
  agents: ConnectedAgent[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** Each row's vault, in a column of its own: the Agents page, which
   *  lists every vault's agents. A vault's own tab leaves it out. */
  showVault?: boolean;
  /** `opener` is the row's button, to give the keyboard back to. */
  onDisconnect: (agent: ConnectedAgent, opener: HTMLElement) => void;
}

/**
 * The screen width each optional column shows from. With the Vault column
 * the others give way sooner, so the agent's name keeps its room.
 */
const SHOWN_FROM = {
  oneVault: {
    createdBy: "hidden lg:table-cell",
    runsOn: "hidden sm:table-cell",
    connected: "hidden md:table-cell",
  },
  everyVault: {
    createdBy: "hidden 2xl:table-cell",
    runsOn: "hidden lg:table-cell",
    connected: "hidden xl:table-cell",
  },
} as const;

const SKELETON_ROWS = [0, 1, 2, 3];

/**
 * Agents, a row each. Its columns are what `GET /v2/agents` returns. On a
 * narrow screen the vault stays longest, then where it runs (on a phone the
 * vault moves under the name), and the name with which agent it is, the
 * last request and Disconnect always stay.
 */
export const AgentsTable = ({
  orgId,
  agents,
  stale = false,
  showVault = false,
  onDisconnect,
}: AgentsTableProps) => {
  const intent = useVaultIntent();
  const shown = SHOWN_FROM[showVault ? "everyVault" : "oneVault"];
  return (
    <div
      className="bg-card overflow-hidden rounded-lg border"
      aria-busy={agents === undefined || stale}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Agent</TableHead>
            {showVault ? (
              <TableHead className="hidden w-44 sm:table-cell">Vault</TableHead>
            ) : null}
            <TableHead className={cn("w-56", shown.createdBy)}>
              Created by
            </TableHead>
            <TableHead className={cn("w-32", shown.runsOn)}>Runs on</TableHead>
            <TableHead className={cn("w-36", shown.connected)}>
              Connected
            </TableHead>
            <TableHead className="w-36">Last request</TableHead>
            <TableHead className="w-12">
              <span className="sr-only">Disconnect</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {agents === undefined
            ? SKELETON_ROWS.map((row) => (
                // A real row's shape: the name with its tile and line, the
                // columns' words, Disconnect.
                <TableRow key={row} aria-hidden="true">
                  <TableCell>
                    <AgentNameSkeleton />
                  </TableCell>
                  {showVault ? (
                    <TableCell className="hidden sm:table-cell">
                      <div className="flex items-center gap-2">
                        <Skeleton className="size-5 shrink-0 rounded-none" />
                        <Skeleton className="h-4 w-24" />
                      </div>
                    </TableCell>
                  ) : null}
                  <TableCell className={shown.createdBy}>
                    <Skeleton className="h-4 w-32" />
                  </TableCell>
                  <TableCell className={shown.runsOn}>
                    <Skeleton className="h-4 w-16" />
                  </TableCell>
                  <TableCell className={shown.connected}>
                    <Skeleton className="h-4 w-20" />
                  </TableCell>
                  <TableCell>
                    <Skeleton className="h-4 w-24" />
                  </TableCell>
                  <TableCell className="py-1 text-right">
                    <Skeleton className="ml-auto size-8 rounded-md" />
                  </TableCell>
                </TableRow>
              ))
            : agents.map((agent) => (
                <TableRow key={agent.id}>
                  <TableCell className="max-w-0">
                    <AgentName
                      agent={agent}
                      href={connectedAgentPath(orgId, agent.id)}
                    >
                      {showVault ? (
                        // A phone has no Vault column: the vault goes under
                        // the name.
                        <span
                          className="text-muted-foreground truncate text-xs sm:hidden"
                          title={agent.vault.name}
                        >
                          {agent.vault.name}
                        </span>
                      ) : null}
                    </AgentName>
                  </TableCell>
                  {showVault ? (
                    <TableCell className="hidden max-w-44 sm:table-cell">
                      <Link
                        href={vaultPath(orgId, agent.vault.id, "agents")}
                        className={cn(
                          TEXT_LINK_CLASS,
                          "flex min-w-0 items-center gap-2",
                        )}
                        title={agent.vault.name}
                        {...intent(agent.vault.id)}
                      >
                        <VaultTile
                          name={agent.vault.name}
                          personal={agent.vault.personal}
                          logoUrl={agent.vault.logoUrl}
                          size="sm"
                        />
                        <span className="truncate">{agent.vault.name}</span>
                      </Link>
                    </TableCell>
                  ) : null}
                  <TableCell
                    className={cn(
                      "text-muted-foreground max-w-56 whitespace-normal break-words",
                      shown.createdBy,
                    )}
                  >
                    {createdByLabel(agent.createdBy)}
                  </TableCell>
                  <TableCell className={shown.runsOn}>
                    {whereItRuns(agent)}
                  </TableCell>
                  <TableCell
                    className={cn("text-muted-foreground", shown.connected)}
                  >
                    <time
                      dateTime={agent.createdAt}
                      title={momentOf(agent.createdAt)}
                    >
                      {dayOf(agent.createdAt)}
                    </time>
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {agent.lastSeenAt ? (
                      <time
                        dateTime={agent.lastSeenAt}
                        title={momentOf(agent.lastSeenAt)}
                      >
                        {lastRequest(agent)}
                      </time>
                    ) : (
                      lastRequest(agent)
                    )}
                  </TableCell>
                  <TableCell className="py-1 text-right">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Disconnect ${agent.name}`}
                      onClick={(event) =>
                        onDisconnect(agent, event.currentTarget)
                      }
                    >
                      <Unplug aria-hidden="true" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
        </TableBody>
      </Table>
      {agents === undefined ? (
        <span className="sr-only">Loading agents</span>
      ) : null}
    </div>
  );
};

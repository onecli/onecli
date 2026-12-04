"use client";

import { useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { MoreHorizontal, Pencil, Unplug, Users } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@onecli/ui/components/tabs";
import { useConnectedAgent } from "@/hooks/use-connected-agents";
import { useVaultIntent } from "@/hooks/use-vault-intent";
import type { ConnectedAgent } from "@/lib/api/v2-agents";
import { agentsPath, vaultPath } from "@/lib/navigation";
import { ActivityLog } from "@/lib/screens/activity/activity-log";
import {
  agoOf,
  momentOf,
  runsOn,
  providerLabel,
  kindLabel,
  createdByLabel,
} from "@/lib/screens/agents/agent-words";
import { AgentTile } from "@/lib/screens/agents/agent-tile";
import { DisconnectAgentDialog } from "@/lib/screens/agents/disconnect-agent-dialog";
import { RenameAgentDialog } from "@/lib/screens/agents/rename-agent-dialog";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ScreenTrail } from "@/lib/screens/screen-trail";
import { pushUrl } from "@/lib/shallow-url";
import { DemoSandboxNote } from "@private/demo-sandbox-note";
import { AgentPermissions } from "./agent-permissions";
import { AgentScreenSkeleton } from "./agent-screen-skeleton";
import {
  AGENT_TABS,
  AGENT_TAB_WORDS,
  PERMISSIONS_HINT,
  type AgentTab,
} from "./agent-tab-words";

export interface AgentScreenProps {
  orgId: string;
  agentId: string;
}

/** Reads `?tab=`: an unknown or missing value is the first tab. */
export const agentTabFrom = (value: string | null): AgentTab =>
  AGENT_TABS.find((tab) => tab === value) ?? AGENT_TABS[0];

/** The header line's facts after the vault chip, in order. */
export const agentFacts = (
  agent: Pick<
    ConnectedAgent,
    "lastSeenAt" | "runtime" | "expiresAt" | "status"
  >,
  now: number = Date.now(),
): string[] => [
  agent.lastSeenAt
    ? `Last seen ${agoOf(agent.lastSeenAt, now)}`
    : "No request in 30 days",
  `Runs on ${runsOn(agent.runtime)}`,
  ...(agent.expiresAt
    ? [
        `${agent.status === "expired" ? "Expired" : "Expires"} ${momentOf(agent.expiresAt)}`,
      ]
    : []),
];

/**
 * One agent, as the mock's agent page without profiles: its name, the
 * vault it uses, when it was last seen, what it runs on and when its
 * credential expires, a menu (Rename, Disconnect), then Permissions
 * (read only, from its vault's items) and Activity (its requests). An
 * agent the API will not answer for is "Not found", whichever.
 */
export const AgentScreen = ({ orgId, agentId }: AgentScreenProps) => {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const tab = agentTabFrom(params.get("tab"));
  const agent = useConnectedAgent(agentId);
  const vaultIntent = useVaultIntent();
  const [renameOpen, setRenameOpen] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement | null>(null);
  // Focus goes back to the menu that opened the dialog, while it is there.
  const focusBack = (event: Event) => {
    if (!menuButton.current?.isConnected) return;
    event.preventDefault();
    menuButton.current.focus();
  };

  if (agent.isPending) return <AgentScreenSkeleton />;
  if (agent.isError)
    return isNotYours(agent.error) ? (
      <ScreenNotFound />
    ) : (
      <ScreenError
        title="Could not load this agent"
        requestId={requestIdOf(agent.error)}
        onRetry={() => void agent.refetch()}
        retrying={agent.isFetching}
      />
    );

  const it = agent.data;
  // The agent comes with its vault's name: the chip names it on the click.
  const vaultHref = vaultPath(orgId, it.vault.id, "agents");

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <ScreenTrail
          steps={[
            { label: "Agents", href: agentsPath(orgId) },
            { label: it.name },
          ]}
        />
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex min-w-0 items-center gap-3">
              <AgentTile kind={it.kind} className="size-9" />
              <h1 className="min-w-0 text-xl font-semibold tracking-tight break-words">
                {it.name}
              </h1>
            </div>
            <p className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="flex max-w-full min-w-0 items-center gap-1.5">
                Uses
                <Link
                  href={vaultHref}
                  className="bg-allow-wash text-allow focus-visible:ring-ring inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium outline-none hover:underline focus-visible:ring-2"
                  {...vaultIntent(it.vault.id)}
                >
                  <Users className="size-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{it.vault.name}</span>
                </Link>
              </span>
              {it.kind ? <span>{kindLabel(it.kind)}</span> : null}
              {it.provider ? (
                <span>Provider: {providerLabel(it.provider)}</span>
              ) : null}
              <span>Created by: {createdByLabel(it.createdBy)}</span>
              {agentFacts(it).map((fact) => (
                <span
                  key={fact}
                  className={
                    fact.startsWith("Expired")
                      ? "text-destructive-foreground"
                      : undefined
                  }
                >
                  {fact}
                </span>
              ))}
            </p>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={menuButton}
                variant="outline"
                size="icon"
                aria-label={`Actions for ${it.name}`}
              >
                <MoreHorizontal aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setRenameOpen(true)}>
                <Pencil aria-hidden="true" />
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setDisconnectOpen(true)}
              >
                <Unplug aria-hidden="true" />
                Disconnect
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <DemoSandboxNote
          agent={it}
          // The page is about an agent that is gone: back to the agents.
          onEnded={() => router.replace(agentsPath(orgId))}
        />
      </div>

      <Tabs
        value={tab}
        onValueChange={(next) => {
          const query = new URLSearchParams();
          const picked = agentTabFrom(next);
          if (picked !== AGENT_TABS[0]) query.set("tab", picked);
          const qs = query.toString();
          pushUrl(qs ? `${pathname}?${qs}` : pathname);
        }}
        className="gap-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList aria-label={`Sections of ${it.name}`}>
            {AGENT_TABS.map((value) => (
              <TabsTrigger key={value} value={value}>
                {AGENT_TAB_WORDS[value]}
              </TabsTrigger>
            ))}
          </TabsList>
          {tab === "permissions" ? (
            <span className="text-muted-foreground text-sm">
              {PERMISSIONS_HINT}
            </span>
          ) : null}
        </div>
        <TabsContent value="permissions" className="panel-enter">
          <AgentPermissions orgId={orgId} vaultId={it.vaultId} />
        </TabsContent>
        <TabsContent value="activity" className="panel-enter">
          <ActivityLog
            orgId={orgId}
            fixedVault={it.vaultId}
            fixedAgent={it.id}
            waiting
          />
        </TabsContent>
      </Tabs>

      <RenameAgentDialog
        agent={it}
        open={renameOpen}
        onOpenChange={setRenameOpen}
        onCloseAutoFocus={focusBack}
      />
      <DisconnectAgentDialog
        agent={it}
        open={disconnectOpen}
        onOpenChange={setDisconnectOpen}
        onCloseAutoFocus={focusBack}
        // The page is about an agent that is gone: back to the list.
        onDisconnected={() => router.replace(agentsPath(orgId))}
      />
    </div>
  );
};

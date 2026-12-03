"use client";

import { useId, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@onecli/ui/components/empty";
import { useAgentList } from "@/hooks/use-connected-agents";
import { useDebouncedSearch } from "@/hooks/use-debounced-search";
import { useVault } from "@/hooks/use-vaults";
import {
  AGENT_SEARCH_MAX,
  AGENTS_PAGE_SIZE,
  type ConnectedAgent,
} from "@/lib/api/v2-agents";
import { V2ApiError } from "@/lib/api/v2-client";
import {
  VaultPicker,
  type PickedVault,
} from "@/lib/screens/items/vault-picker";
import { ListPager } from "@/lib/screens/list-pager";
import {
  FIRST_PAGE_TRAIL,
  pagePlace,
  pageRange,
  trailAfterNext,
  type PageTrail,
} from "@/lib/screens/page-trail";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { pushUrl, replaceUrl } from "@/lib/shallow-url";
import { AgentsSearch } from "./agents-search";
import { AgentsTable } from "./agents-table";
import { ConnectBlock } from "./connect-block";
import { DisconnectAgentDialog } from "./disconnect-agent-dialog";

/** Where an agent list is: its Vault filter, its search and its page. */
export interface AgentListPlace {
  /** The Vault filter's pick (`?vault=`), or null for every vault. A
   *  vault's own tab has no filter, and leaves it null. */
  vault: string | null;
  /** `?q=`: the search, or "" for none. */
  q: string;
  /** `?cursor=`: the page of the list, or null for the first. */
  cursor: string | null;
}

export interface AgentListProps {
  orgId: string;
  place: AgentListPlace;
  /** The URL of this list at another place: the page it is on, with the
   *  place in its query. */
  hrefOf: (place: AgentListPlace) => string;
  /**
   * Set on a vault's Agents tab: every row is this vault's, so there is no
   * Vault filter and no Vault column. Unset on the Agents page, which lists
   * every vault the person can use.
   */
  fixedVault?: PickedVault;
  /** Connect an agent, in the block a list with no agents shows. */
  connect: React.ReactNode;
  /** Drawn at the end of the search row: the tab's Connect an agent. */
  toolbarEnd?: React.ReactNode;
}

/** `?q=` as the API takes it: trimmed, and never longer than it allows. */
export const agentSearchFrom = (raw: string | null): string =>
  (raw ?? "").trim().slice(0, AGENT_SEARCH_MAX);

/**
 * A list of agents, newest first, with search and pages, and on the Agents
 * page a Vault filter. Its place is in the URL, so a reload and a shared
 * link show the same rows. An organization may hold hundreds of agents:
 * only one page is ever asked for, and the vaults are searched on the
 * server, never listed whole.
 */
export const AgentList = ({
  orgId,
  place,
  hrefOf,
  fixedVault,
  connect,
  toolbarEnd,
}: AgentListProps) => {
  const { q, cursor } = place;
  const filter = fixedVault === undefined ? place.vault : null;
  const vaultId = fixedVault?.id ?? filter;

  // A new search starts at its first page, in one history entry. It keeps
  // the Vault filter.
  const [typed, search] = useDebouncedSearch({
    committed: q,
    normalize: agentSearchFrom,
    commit: (next) =>
      replaceUrl(hrefOf({ vault: filter, q: next, cursor: null })),
  });
  // A new filter is a new list, from its first page. Back returns to the
  // one before. It keeps the search.
  const filterTo = (vault: string | null) =>
    pushUrl(hrefOf({ vault, q, cursor: null }));
  const showAll = () =>
    fixedVault === undefined
      ? pushUrl(hrefOf({ vault: null, q: "", cursor: null }))
      : search("");

  const listKey = `${vaultId}\n${q}`;
  const [walked, setWalked] = useState<{ key: string; trail: PageTrail }>({
    key: listKey,
    trail: FIRST_PAGE_TRAIL,
  });
  const trail = walked.key === listKey ? walked.trail : FIRST_PAGE_TRAIL;
  const pageAt = pagePlace(trail, cursor);

  const agents = useAgentList(vaultId, q, cursor, {
    fixed: fixedVault !== undefined,
  });
  // The filter's vault, for its name: from the vault lists already read
  // (the picker) on the click, then its own answer.
  const filtered = useVault(filter ?? "", { enabled: filter !== null });
  const rows = agents.data?.data;
  const nextCursor = agents.data?.nextCursor ?? null;
  // A row of this list (not the last list's, kept while it loads) names
  // the filter's vault too, before the vault's own answer is back.
  const named = agents.isPlaceholderData ? undefined : rows?.[0]?.vault;
  const filterVault: PickedVault | null =
    filter === null
      ? null
      : {
          id: filter,
          name: filtered.data?.name ?? named?.name ?? "Vault",
          personal: filtered.data?.personal ?? named?.personal ?? false,
        };

  const [disconnecting, setDisconnecting] = useState<ConnectedAgent | null>(
    null,
  );
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const searchBox = useRef<HTMLDivElement>(null);
  const returnFocus = (event: Event) => {
    event.preventDefault();
    const row = opener.current;
    if (row?.isConnected) row.focus();
    else searchBox.current?.querySelector("input")?.focus();
  };
  const vaultLabel = useId();

  const firstHref = hrefOf({ vault: filter, q, cursor: null });
  // A cursor the API no longer takes (400) is a dead link, not a failure.
  const deadLink =
    cursor !== null &&
    agents.error instanceof V2ApiError &&
    agents.error.status === 400;
  // A filter on a vault that is gone, or no longer the person's.
  const filterGone = filter !== null && isNotYours(agents.error);
  // No agents at all, and nothing narrowing the list: the connect block,
  // with nothing to search or filter.
  const none =
    rows?.length === 0 && cursor === null && q === "" && filter === null;

  const where = fixedVault ? "this vault" : filterVault?.name;
  const noMatch = q
    ? where
      ? `No agent on ${where} has “${q}” in its name.`
      : `No agent has “${q}” in its name.`
    : `No agent is connected to ${where ?? "this vault"}.`;

  const body = (() => {
    if (filterGone)
      return (
        <Empty className="bg-card rounded-lg border">
          <EmptyHeader>
            <EmptyTitle>Vault not found</EmptyTitle>
            <EmptyDescription>
              This vault is gone, or you can no longer use it.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" onClick={showAll}>
              Show all agents
            </Button>
          </EmptyContent>
        </Empty>
      );
    if (agents.isError && !deadLink)
      return (
        <ScreenError
          title={
            fixedVault
              ? "Could not load this vault's agents"
              : "Could not load your agents"
          }
          requestId={requestIdOf(agents.error)}
          onRetry={() => void agents.refetch()}
          retrying={agents.isFetching}
        />
      );
    if (deadLink || (rows?.length === 0 && cursor !== null))
      return (
        <Empty className="bg-card rounded-lg border">
          <EmptyHeader>
            <EmptyTitle>Nothing on this page</EmptyTitle>
            <EmptyDescription>
              This link points to a page of the list that is no longer there.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button asChild variant="outline">
              <Link href={firstHref}>Go to the first page</Link>
            </Button>
          </EmptyContent>
        </Empty>
      );
    if (none)
      return (
        <ConnectBlock
          action={connect}
          reach={fixedVault ? "this vault" : "the vault you pick"}
        />
      );
    if (rows?.length === 0)
      return (
        <Empty className="bg-card rounded-lg border">
          <EmptyHeader>
            <EmptyTitle>No agent matches</EmptyTitle>
            <EmptyDescription className="break-words">
              {noMatch}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" onClick={showAll}>
              Show all agents
            </Button>
          </EmptyContent>
        </Empty>
      );
    return (
      <>
        <AgentsTable
          orgId={orgId}
          agents={rows}
          stale={agents.isPlaceholderData}
          showVault={fixedVault === undefined}
          onDisconnect={(agent, from) => {
            opener.current = from;
            setDisconnecting(agent);
            setDisconnectOpen(true);
          }}
        />
        {rows && (cursor !== null || nextCursor !== null) ? (
          <ListPager
            noun="agents"
            range={pageRange(pageAt.page, AGENTS_PAGE_SIZE, rows.length)}
            loading={agents.isPlaceholderData}
            previousHref={
              pageAt.previous === undefined
                ? null
                : hrefOf({ vault: filter, q, cursor: pageAt.previous })
            }
            firstHref={pageAt.page === null ? firstHref : null}
            nextHref={
              nextCursor && !agents.isPlaceholderData
                ? hrefOf({ vault: filter, q, cursor: nextCursor })
                : null
            }
            onNext={() => {
              if (nextCursor)
                setWalked({
                  key: listKey,
                  trail: trailAfterNext(trail, cursor, nextCursor),
                });
            }}
          />
        ) : null}
      </>
    );
  })();

  return (
    <div className="flex flex-col gap-4">
      {none ? null : (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div
            ref={searchBox}
            className="flex flex-col gap-3 sm:flex-1 sm:flex-row sm:items-center"
          >
            <AgentsSearch value={typed} onChange={search} />
            {fixedVault === undefined ? (
              <>
                <span id={vaultLabel} className="sr-only">
                  Vault
                </span>
                <VaultPicker
                  labelledBy={vaultLabel}
                  value={filterVault}
                  onChange={(vault) => filterTo(vault.id)}
                  anyChoice={{
                    label: "All vaults",
                    onPick: () => filterTo(null),
                  }}
                  className="bg-card h-9 sm:w-56"
                />
              </>
            ) : null}
          </div>
          {toolbarEnd}
        </div>
      )}
      {body}
      <DisconnectAgentDialog
        agent={disconnecting}
        open={disconnectOpen}
        onOpenChange={setDisconnectOpen}
        onCloseAutoFocus={returnFocus}
      />
    </div>
  );
};

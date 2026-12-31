"use client";

import { useMemo, useRef, useState } from "react";
import { Plug } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@onecli/ui/components/empty";
import { useDebouncedSearch } from "@/hooks/use-debounced-search";
import {
  SESSIONS_PAGE_SIZE,
  type AgentSessionSummary,
} from "@/lib/api/v2-agent-sessions";
import { SlidingNav } from "@/lib/components/sliding-tabs-list";
import { TabsActionRow } from "@/lib/components/tabs-action";
import { sessionPath } from "@/lib/navigation";
import { DeadPage } from "@/lib/screens/dead-page";
import {
  failedToShow,
  isDeadCursor,
  requestIdOf,
} from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { TrailPager } from "@/lib/screens/trail-pager";
import { replaceUrl } from "@/lib/shallow-url";
import { EndSessionDialog } from "./end-session-dialog";
import { ChangeSessionEndDialog } from "./change-session-end-dialog";
import { RenameSessionDialog } from "./rename-session-dialog";
import { SessionsSearch } from "./sessions-search";
import { SessionsTable } from "./sessions-table";
import {
  SESSION_LIST_TABS,
  SESSION_LIST_TAB_WORDS,
  inListOrder,
  sessionSearchFrom,
  type SessionListPlace,
  type SessionListTab,
} from "./session-words";
import { useSessionListPage } from "./use-session-list-page";

export interface SessionListProps {
  orgId: string;
  /** The vault whose sessions these are: every row is this vault's. */
  vaultId: string;
  /** Only the sessions this identity started. Unset: everyone's. */
  identityId?: string;
  place: SessionListPlace;
  /** The URL of this list at another place. */
  hrefOf: (place: SessionListPlace) => string;
  /** New agent session, in the block a list with no session shows.
   *  Unset where the page cannot start one. */
  start?: React.ReactNode;
  /** What the list says of itself. Unset: a vault's words. */
  words?: SessionListWords;
  /** Drawn at the end of the tabs' line: the page's New agent session. */
  toolbarEnd?: React.ReactNode;
  /** This page with a session's panel over it: a row opens its session
   *  there, in place. Left out: a session's name opens it over its vault's
   *  list, another page. */
  panelHref?: (session: AgentSessionSummary) => string;
}

/** The words that differ with whose sessions the list holds. */
export interface SessionListWords {
  /** The block a list with no session on its tab shows. */
  none: (tab: SessionListTab) => { title: string; description: string };
  /** The title over a read that failed. */
  loadFailed: string;
  /** The sentence for a search that found nothing. */
  noMatch: (tab: SessionListTab, q: string) => string;
}

const VAULT_WORDS: SessionListWords = {
  none: (tab) => ({
    title:
      tab === "live" ? "No active agent sessions" : "No agent sessions yet",
    description:
      "A session is what an agent runs with: the services you tick, until the time you choose, and nothing else. Start one and hand its token to your agent.",
  }),
  loadFailed: "Could not load this vault's agent sessions",
  noMatch: (tab, q) =>
    `No ${tab === "live" ? "active session" : "session"} on this vault has “${q}” in its name.`,
};

type Acting = {
  what: "rename" | "end" | "changeEnd";
  session: AgentSessionSummary;
} | null;

/**
 * A vault's agent sessions, or the ones one identity started, newest
 * first, under two tabs: All sessions and Active sessions (the ones not
 * over), with search and pages. Its place is in the URL, so a reload and a
 * shared link show the same rows. Only one page is ever asked for.
 */
export const SessionList = ({
  orgId,
  vaultId,
  identityId,
  place,
  hrefOf,
  start,
  words = VAULT_WORDS,
  toolbarEnd,
  panelHref,
}: SessionListProps) => {
  const { state, q, cursor } = place;

  // A new search starts at its first page, in one history entry.
  const [typed, search] = useDebouncedSearch({
    committed: q,
    normalize: sessionSearchFrom,
    commit: (next) => replaceUrl(hrefOf({ state, q: next, cursor: null })),
  });

  const listKey = `${vaultId}\n${identityId ?? ""}\n${state}\n${q}`;

  const sessions = useSessionListPage(vaultId, place, identityId ?? null);
  const page = sessions.data?.data;
  // The last tab's rows stay while this one loads, unless it had none: an
  // empty list is this tab's word only once this tab answers.
  const kept = sessions.isPlaceholderData && page?.length === 0;
  const rows = useMemo(
    () => (page && !kept ? inListOrder(page) : undefined),
    [page, kept],
  );
  const nextCursor = sessions.data?.nextCursor ?? null;

  // The session a dialog is about stays while the dialog fades out.
  const [acting, setActing] = useState<Acting>(null);
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const searchBox = useRef<HTMLDivElement>(null);
  const act =
    (what: NonNullable<Acting>["what"]) =>
    (session: AgentSessionSummary, from: HTMLElement | null) => {
      opener.current = from;
      setActing({ what, session });
      setOpen(true);
    };
  const returnFocus = (event: Event) => {
    event.preventDefault();
    const row = opener.current;
    // The row is gone once its session ended: the search takes the keyboard.
    if (row?.isConnected) row.focus();
    else searchBox.current?.querySelector("input")?.focus();
  };
  const openFor = (what: NonNullable<Acting>["what"]) =>
    open && acting?.what === what;

  const firstHref = hrefOf({ state, q, cursor: null });
  // A cursor the API no longer takes (400) is a dead link, not a failure.
  const deadLink = isDeadCursor(cursor, sessions.error);
  const none = rows?.length === 0 && cursor === null && q === "";

  const body = (() => {
    if (failedToShow(sessions) && !deadLink)
      return (
        <ScreenError
          title={words.loadFailed}
          requestId={requestIdOf(sessions.error)}
          onRetry={() => void sessions.refetch()}
          retrying={sessions.isFetching}
        />
      );
    if (deadLink || (rows?.length === 0 && cursor !== null))
      return <DeadPage firstHref={firstHref} />;
    if (none)
      return (
        <Empty className="bg-card rounded-lg border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Plug aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>{words.none(state).title}</EmptyTitle>
            <EmptyDescription>{words.none(state).description}</EmptyDescription>
          </EmptyHeader>
          {start ? <EmptyContent>{start}</EmptyContent> : null}
        </Empty>
      );
    if (rows?.length === 0)
      return (
        <Empty className="bg-card rounded-lg border">
          <EmptyHeader>
            <EmptyTitle>No session matches</EmptyTitle>
            <EmptyDescription className="break-words">
              {words.noMatch(state, q)}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" onClick={() => search("")}>
              Show all sessions
            </Button>
          </EmptyContent>
        </Empty>
      );
    return (
      <>
        <SessionsTable
          hrefOf={
            panelHref ??
            ((session) => sessionPath(orgId, session.vaultId, session.id))
          }
          inPlace={panelHref !== undefined}
          sessions={rows}
          stale={sessions.isPlaceholderData}
          onRename={act("rename")}
          onChangeEnd={act("changeEnd")}
          onEnd={act("end")}
        />
        {rows ? (
          <TrailPager
            noun="sessions"
            listKey={listKey}
            pageSize={SESSIONS_PAGE_SIZE}
            cursor={cursor}
            rows={rows.length}
            nextCursor={nextCursor}
            stale={sessions.isPlaceholderData}
            hrefOf={(next) => hrefOf({ state, q, cursor: next })}
          />
        ) : null}
      </>
    );
  })();

  return (
    <div className="flex flex-col gap-4">
      {/* One line: the tabs, the search past a separator, and the page's
          button at its end. A list with no session at all has the tabs
          alone: there is nothing to search. */}
      <TabsActionRow
        tabs={
          // Links, not tabs: each is its own address, and Back returns to
          // the other. A tab opens at its first page, in place.
          <SlidingNav
            label="Which sessions"
            className="w-full"
            current={state}
            inPlace
            links={SESSION_LIST_TABS.map((tab) => ({
              key: tab,
              label: SESSION_LIST_TAB_WORDS[tab],
              // The search as typed: one still waiting to be asked for
              // goes along, and is not lost.
              href: hrefOf({
                state: tab,
                q: sessionSearchFrom(typed),
                cursor: null,
              }),
            }))}
          />
        }
        beside={
          none ? undefined : (
            <div ref={searchBox} className="w-full sm:w-72">
              <SessionsSearch value={typed} onChange={search} />
            </div>
          )
        }
        action={none ? undefined : toolbarEnd}
      >
        {body}
      </TabsActionRow>
      <RenameSessionDialog
        session={acting?.what === "rename" ? acting.session : null}
        open={openFor("rename")}
        onOpenChange={setOpen}
        onCloseAutoFocus={returnFocus}
      />
      <EndSessionDialog
        session={acting?.what === "end" ? acting.session : null}
        open={openFor("end")}
        onOpenChange={setOpen}
        onCloseAutoFocus={returnFocus}
      />
      <ChangeSessionEndDialog
        session={acting?.what === "changeEnd" ? acting.session : null}
        open={openFor("changeEnd")}
        onOpenChange={setOpen}
        onCloseAutoFocus={returnFocus}
      />
    </div>
  );
};

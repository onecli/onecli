"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { CalendarClock, CircleStop, RotateCcw } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@onecli/ui/components/sheet";
import { Tabs, TabsContent, TabsTrigger } from "@onecli/ui/components/tabs";
import { cn } from "@onecli/ui/lib/utils";
import { DemoSandboxNote } from "@private/demo-sandbox-note";
import { useAgentSession } from "@/hooks/use-agent-sessions";
import { useVaultIntent } from "@/hooks/use-vault-intent";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import { SlidingTabsList } from "@/lib/components/sliding-tabs-list";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { vaultPath } from "@/lib/navigation";
import { ActivityLog } from "@/lib/screens/activity/activity-log";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import { ChangeSessionEndDialog } from "./change-session-end-dialog";
import { EndSessionDialog } from "./end-session-dialog";
import { NewSessionDialog } from "./new-session-dialog";
import { SessionMoment } from "./session-moment";
import { SessionNameEditor } from "./session-name-editor";
import { SESSION_LOG_PREFIX, useSessionPanel } from "./session-panel-place";
import { SessionPanelSkeleton } from "./session-panel-skeleton";
import {
  SESSION_PANEL_TABS,
  SESSION_PANEL_TAB_WORDS,
  type SessionPanelTab,
} from "./session-panel-words";
import { SessionServices } from "./session-services";
import { SessionStatusBadge } from "./session-status-badge";
import { SessionTile } from "./session-tile";
import {
  SESSION_STATUS_WORDS,
  isNotOver,
  lastUsed,
  pausedSentence,
  sessionEndedAt,
  sessionLine,
  starterLabel,
} from "./session-words";
import { StartedBy } from "./started-by";

export interface SessionPanelProps {
  orgId: string;
  /** The vault whose list the panel is over: a session of another vault
   *  is not shown there. Left out where the page is no one vault's
   *  (Usage): the panel then names the session's vault. */
  vaultId?: string;
}

/** Who started it, when, when it ends (or ended), and when it was last
 *  used. */
const factsOf = (
  it: AgentSession,
  orgId: string,
): [string, React.ReactNode][] => {
  const stopped = sessionEndedAt(it);
  return [
    [
      "Started by",
      // The name alone: the identity that started it, a link to its page,
      // or the person.
      it.startedBy.identity ? (
        <StartedBy
          key="by"
          orgId={orgId}
          vaultId={it.vaultId}
          startedBy={it.startedBy}
        />
      ) : (
        starterLabel(it.startedBy)
      ),
    ],
    ["Created", <SessionMoment key="created" iso={it.createdAt} />],
    isNotOver(it)
      ? [
          "Ends",
          it.expiresAt ? (
            <SessionMoment key="ends" iso={it.expiresAt} />
          ) : (
            "Until ended"
          ),
        ]
      : [
          SESSION_STATUS_WORDS[it.status],
          stopped ? <SessionMoment key="stopped" iso={stopped} /> : "",
        ],
    ["Last used", lastUsed(it)],
  ];
};

const PanelBody = ({
  orgId,
  vaultId,
  sessionId,
  onClose,
}: SessionPanelProps & {
  sessionId: string;
  onClose: () => void;
}) => {
  const session = useAgentSession(sessionId);
  const vaultIntent = useVaultIntent();
  const [tab, setTab] = useState<SessionPanelTab>(SESSION_PANEL_TABS[0]);
  const [acting, setActing] = useState<"changeEnd" | "end" | "again" | null>(
    null,
  );
  const opener = useRef<HTMLElement | null>(null);
  const act =
    (what: NonNullable<typeof acting>) =>
    (event: React.MouseEvent<HTMLElement>) => {
      opener.current = event.currentTarget;
      setActing(what);
    };
  // Focus goes back to the button that opened the dialog, while it is
  // there: End replaces the live buttons with Start again.
  const focusBack = (event: Event) => {
    if (!opener.current?.isConnected) return;
    event.preventDefault();
    opener.current.focus();
  };
  const closeOn = (what: NonNullable<typeof acting>) => (open: boolean) => {
    if (!open && acting === what) setActing(null);
  };

  if (session.isPending)
    return (
      <>
        <SheetTitle className="sr-only">Agent session</SheetTitle>
        <SessionPanelSkeleton />
        <span className="sr-only">Loading the session</span>
      </>
    );

  // A session never changes vault: one of another vault is not this
  // list's, whatever the address says.
  const missing =
    (session.isError && isNotYours(session.error)) ||
    (session.data !== undefined &&
      vaultId !== undefined &&
      session.data.vaultId !== vaultId);
  if (missing)
    return (
      <SheetHeader>
        <SheetTitle>Session not found</SheetTitle>
        <SheetDescription>
          {vaultId === undefined
            ? "There is no such agent session, or you cannot use it."
            : "This vault has no such agent session, or you cannot use it."}
        </SheetDescription>
      </SheetHeader>
    );
  if (session.isError)
    return (
      <>
        <SheetHeader>
          <SheetTitle className="sr-only">Agent session</SheetTitle>
        </SheetHeader>
        <div className="p-4">
          <ScreenError
            title="Could not load this session"
            requestId={requestIdOf(session.error)}
            onRetry={() => void session.refetch()}
            retrying={session.isFetching}
          />
        </div>
      </>
    );

  const it = session.data;
  const live = isNotOver(it);
  // The row the list held stands in until the session's own read answers:
  // it has everything but the services by name.
  const loaded = !session.isPlaceholderData;
  const line = sessionLine(it);
  const vault = { id: it.vaultId, name: it.vault.name };

  return (
    <>
      <SheetHeader className="gap-3 border-b pr-12">
        <SheetTitle className="sr-only">Agent session</SheetTitle>
        <div className="flex min-w-0 items-center gap-3">
          <SessionTile startedBy={it.startedBy} className="size-9" />
          <SessionNameEditor session={it} />
          <SessionStatusBadge status={it.status} className="shrink-0" />
        </div>
        {line || vaultId === undefined ? (
          <SheetDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {/* Over a page that is no one vault's, the panel says whose
                session this is. */}
            {vaultId === undefined ? (
              <Link
                href={vaultPath(orgId, it.vaultId)}
                className={cn(
                  TEXT_LINK_CLASS,
                  "text-foreground inline-flex min-w-0 items-center gap-1.5",
                )}
                {...vaultIntent(it.vaultId)}
              >
                <VaultTile
                  name={it.vault.name}
                  logoUrl={it.vault.logoUrl}
                  color={it.vault.color}
                  size="sm"
                />
                <span className="truncate">{it.vault.name}</span>
              </Link>
            ) : null}
            {line ? <span className="break-words">{line}</span> : null}
          </SheetDescription>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {live ? (
            <>
              <Button variant="outline" size="sm" onClick={act("changeEnd")}>
                <CalendarClock aria-hidden="true" />
                Change end
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="text-destructive-foreground"
                onClick={act("end")}
              >
                <CircleStop aria-hidden="true" />
                End session
              </Button>
            </>
          ) : (
            <Button size="sm" disabled={!loaded} onClick={act("again")}>
              <RotateCcw aria-hidden="true" />
              Start again
            </Button>
          )}
        </div>
      </SheetHeader>

      <div className="flex flex-col gap-4 p-4">
        {it.status === "paused" ? (
          <p className="text-sm">{pausedSentence(it.startedBy)}</p>
        ) : null}
        {/* The session is gone with its sandbox: the panel closes. */}
        <DemoSandboxNote session={it} onEnded={onClose} />
        <dl className="bg-muted/60 [&>div]:border-border grid grid-cols-2 border sm:grid-cols-4 [&>div]:px-4 [&>div]:py-3 sm:[&>div:nth-child(n+2)]:border-l">
          {factsOf(it, orgId).map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-muted-foreground text-xs">{label}</dt>
              <dd className="mt-0.5 text-sm break-words">{value}</dd>
            </div>
          ))}
        </dl>
        <Tabs
          value={tab}
          onValueChange={(next) =>
            setTab(SESSION_PANEL_TABS.find((known) => known === next) ?? tab)
          }
          className="gap-4"
        >
          <SlidingTabsList active={tab} aria-label={`Sections of ${it.name}`}>
            {SESSION_PANEL_TABS.map((value) => (
              <TabsTrigger key={value} value={value}>
                {SESSION_PANEL_TAB_WORDS[value]}
              </TabsTrigger>
            ))}
          </SlidingTabsList>
          <TabsContent value="activity">
            <ActivityLog
              orgId={orgId}
              vaultId={it.vaultId}
              fixedSession={it.id}
              paramPrefix={SESSION_LOG_PREFIX}
              compact
              waiting
            />
          </TabsContent>
          <TabsContent value="services">
            <SessionServices orgId={orgId} session={it} loaded={loaded} />
          </TabsContent>
        </Tabs>
      </div>

      <ChangeSessionEndDialog
        session={it}
        open={acting === "changeEnd"}
        onOpenChange={closeOn("changeEnd")}
        onCloseAutoFocus={focusBack}
      />
      <EndSessionDialog
        session={it}
        open={acting === "end"}
        onOpenChange={closeOn("end")}
        onCloseAutoFocus={focusBack}
      />
      {/* Mounted only once the services are read: the fields start from
          them. */}
      {!live && loaded ? (
        <NewSessionDialog
          orgId={orgId}
          vault={vault}
          open={acting === "again"}
          onOpenChange={closeOn("again")}
          onCloseAutoFocus={focusBack}
          repeat={it}
        />
      ) : null}
    </>
  );
};

/**
 * One agent session, in a panel over the page that opened it (its vault's
 * list, or Usage): its name (renamed in place), its state, Change end and
 * End (or Start again once it is over), who started it and when, then
 * two tabs: its activity (with its calls that wait on a person) and the
 * services it may use. The panel's place is the page's address
 * (`?open=`), so Back closes it and a link opens it, and the page under it
 * keeps its tab, search and page.
 */
export const SessionPanel = ({ orgId, vaultId }: SessionPanelProps) => {
  const { sessionId, close } = useSessionPanel();
  // The session stays while the panel slides out.
  const [shown, setShown] = useState(sessionId);
  if (sessionId !== null && sessionId !== shown) setShown(sessionId);
  return (
    <Sheet
      open={sessionId !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <SheetContent
        aria-describedby={undefined}
        className="w-full gap-0 overflow-y-auto sm:max-w-[672px]"
      >
        {shown ? (
          <PanelBody
            key={shown}
            orgId={orgId}
            vaultId={vaultId}
            sessionId={shown}
            onClose={close}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
};

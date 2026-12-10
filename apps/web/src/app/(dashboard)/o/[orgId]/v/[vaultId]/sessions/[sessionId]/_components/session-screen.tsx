"use client";

import { useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { CalendarClock, CircleStop, RotateCcw, Users } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@onecli/ui/components/tabs";
import { useAgentSession } from "@/hooks/use-agent-sessions";
import { useVaultIntent } from "@/hooks/use-vault-intent";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { vaultPath } from "@/lib/navigation";
import { ActivityLog } from "@/lib/screens/activity/activity-log";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ScreenTrail } from "@/lib/screens/screen-trail";
import { EndSessionDialog } from "@/lib/screens/sessions/end-session-dialog";
import { ChangeSessionEndDialog } from "@/lib/screens/sessions/change-session-end-dialog";
import { NewSessionDialog } from "@/lib/screens/sessions/new-session-dialog";
import { SessionTile } from "@/lib/screens/sessions/session-tile";
import {
  SESSION_STATUS_WORDS,
  isNotOver,
  lastUsedFact,
  pausedSentence,
  sessionLine,
  stateSentence,
} from "@/lib/screens/sessions/session-words";
import { StartedBy } from "@/lib/screens/sessions/started-by";
import { WaitingAccessRequests } from "@/lib/screens/sessions/waiting-access-requests";
import { pushUrl } from "@/lib/shallow-url";
import { DemoSandboxNote } from "@private/demo-sandbox-note";
import { SessionAsked } from "./session-asked";
import { SessionNameEditor } from "./session-name-editor";
import { SessionScreenSkeleton } from "./session-screen-skeleton";
import { SessionServices } from "./session-services";
import {
  SESSION_TABS,
  SESSION_TAB_WORDS,
  sessionTabFrom,
  type SessionTab,
} from "./session-tab-words";

export interface SessionScreenProps {
  orgId: string;
  /** The vault the address names. A session of another vault is not on
   *  this page. */
  vaultId: string;
  sessionId: string;
}

const STATUS_BADGE = {
  live: "allow",
  paused: "ask",
  expired: "secondary",
  ended: "secondary",
} as const satisfies Record<
  AgentSessionSummary["status"],
  React.ComponentProps<typeof Badge>["variant"]
>;

/**
 * One agent session: its name (renamed in place), its state, who started
 * it and how, and when it ends. A live one offers Change end and End. One that is over offers Start again, which opens the
 * New agent session dialog filled from it. Then what waits on a person,
 * and three lists: its services, what it asked for, and its activity. A
 * session the API will not answer for is "Not found", whichever.
 */
export const SessionScreen = ({
  orgId,
  vaultId,
  sessionId,
}: SessionScreenProps) => {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const requestId = params.get("request") || null;
  const tab = sessionTabFrom(params.get("tab"), requestId);
  const session = useAgentSession(sessionId);
  const vaultIntent = useVaultIntent();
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

  if (session.isPending) return <SessionScreenSkeleton />;
  if (session.isError)
    return isNotYours(session.error) ? (
      <ScreenNotFound />
    ) : (
      <ScreenError
        title="Could not load this session"
        requestId={requestIdOf(session.error)}
        onRetry={() => void session.refetch()}
        retrying={session.isFetching}
      />
    );

  const it = session.data;
  // A session never changes vault, so an address that names another vault
  // was typed by hand: there is no such page.
  if (it.vaultId !== vaultId) return <ScreenNotFound />;
  const live = isNotOver(it);
  // The row a list held stands in until the session's own read answers:
  // it has everything but the services by name.
  const loaded = !session.isPlaceholderData;
  const vault = { id: it.vaultId, name: it.vault.name };
  const sessionsHref = vaultPath(orgId, it.vaultId, "sessions");
  // The header's facts. An empty one is left out, so the line never shows
  // a label with nothing after it.
  const line = sessionLine(it);
  const used = lastUsedFact(it);

  const hrefOf = (next: SessionTab, cursor: string | null = null) => {
    const query = new URLSearchParams();
    if (next !== SESSION_TABS[0]) query.set("tab", next);
    if (cursor) query.set("cursor", cursor);
    const qs = query.toString();
    return qs ? `${pathname}?${qs}` : pathname;
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <ScreenTrail
          steps={[
            { label: "Agent sessions", href: sessionsHref },
            { label: it.name },
          ]}
        />
        <div className="flex flex-wrap items-start justify-between gap-4">
          {/* 18rem before it gives way: on a phone the buttons go under
              the name, which then has the whole row and breaks at words. */}
          <div className="flex min-w-0 flex-1 basis-72 flex-col gap-1.5">
            <div className="flex min-w-0 items-center gap-3">
              <SessionTile kind={it.kind} className="size-9" />
              <SessionNameEditor session={it} />
              <Badge variant={STATUS_BADGE[it.status]} className="shrink-0">
                {SESSION_STATUS_WORDS[it.status]}
              </Badge>
            </div>
            {it.status === "paused" ? (
              <p className="text-sm">{pausedSentence(it.startedBy)}</p>
            ) : null}
            <p className="text-sm">{stateSentence(it)}</p>
            <p className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="flex max-w-full min-w-0 items-center gap-1.5">
                On
                <Link
                  href={vaultPath(orgId, it.vaultId)}
                  className="bg-allow-wash text-allow focus-visible:ring-ring inline-flex min-w-0 items-center gap-1 px-1.5 py-0.5 text-xs font-medium outline-none hover:underline focus-visible:ring-2"
                  {...vaultIntent(it.vaultId)}
                >
                  <Users className="size-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{it.vault.name}</span>
                </Link>
              </span>
              {line ? <span className="break-words">{line}</span> : null}
              <span className="break-words">
                Started by{" "}
                <StartedBy
                  orgId={orgId}
                  vaultId={it.vaultId}
                  startedBy={it.startedBy}
                />
              </span>
              {used ? <span className="break-words">{used}</span> : null}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {live ? (
              <>
                <Button variant="outline" onClick={act("changeEnd")}>
                  <CalendarClock aria-hidden="true" />
                  Change end
                </Button>
                <Button
                  variant="outline"
                  className="text-destructive-foreground"
                  onClick={act("end")}
                >
                  <CircleStop aria-hidden="true" />
                  End session
                </Button>
              </>
            ) : (
              <Button disabled={!loaded} onClick={act("again")}>
                <RotateCcw aria-hidden="true" />
                Start again
              </Button>
            )}
          </div>
        </div>
        <DemoSandboxNote
          session={it}
          // The sandbox is gone and its session with it: back to the list.
          onEnded={() => router.replace(sessionsHref)}
        />
      </div>

      {live ? (
        <WaitingAccessRequests
          orgId={orgId}
          vault={vault}
          sessionId={it.id}
          markedId={requestId}
        />
      ) : null}

      <Tabs
        value={tab}
        onValueChange={(next) => pushUrl(hrefOf(sessionTabFrom(next)))}
        className="gap-4"
      >
        <TabsList aria-label={`Sections of ${it.name}`}>
          {SESSION_TABS.map((value) => (
            <TabsTrigger key={value} value={value}>
              {SESSION_TAB_WORDS[value]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="services" className="panel-enter">
          <SessionServices orgId={orgId} session={it} loaded={loaded} />
        </TabsContent>
        <TabsContent value="asked" className="panel-enter">
          <SessionAsked
            session={it}
            cursor={tab === "asked" ? params.get("cursor") || null : null}
            hrefOf={(cursor) => hrefOf("asked", cursor)}
            markedId={requestId}
          />
        </TabsContent>
        <TabsContent value="activity" className="panel-enter">
          <ActivityLog
            orgId={orgId}
            vaultId={it.vaultId}
            fixedSession={it.id}
            waiting
          />
        </TabsContent>
      </Tabs>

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
    </div>
  );
};

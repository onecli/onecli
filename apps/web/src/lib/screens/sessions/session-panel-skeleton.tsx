import { SheetHeader } from "@onecli/ui/components/sheet";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { ActivityLogSkeleton } from "@/lib/screens/activity/activity-log-skeleton";
import {
  SESSION_PANEL_TABS,
  SESSION_PANEL_TAB_WORDS,
} from "./session-panel-words";

const FACTS = [0, 1, 2, 3];

/**
 * A session's panel while its first read is on its way, shaped like the
 * panel: the tile, the name and the state over the line and the buttons,
 * then the four facts, the two tabs and the first tab's log. Only when no
 * list row stands in for the session: a row opened from a list paints the
 * panel at once. Hidden from a screen reader: the caller says it is
 * loading.
 */
export const SessionPanelSkeleton = () => (
  <div aria-hidden="true">
    <SheetHeader className="gap-3 border-b pr-12">
      <div className="flex items-center gap-3">
        <Skeleton className="size-9 shrink-0" />
        <Skeleton className="h-6 w-48 max-w-[50%]" />
        <Skeleton className="h-5 w-14" />
      </div>
      <Skeleton className="h-4 w-40" />
      <div className="flex gap-2">
        <Skeleton className="h-8 w-28" />
        <Skeleton className="h-8 w-32" />
      </div>
    </SheetHeader>
    <div className="flex flex-col gap-4 p-4">
      <div className="bg-muted/60 grid grid-cols-2 border sm:grid-cols-4">
        {FACTS.map((fact) => (
          <div key={fact} className="flex flex-col gap-1.5 px-4 py-3">
            <Skeleton className="h-3 w-16" />
            <Skeleton className="h-4 w-20" />
            {/* Created and Ends: a day over a time. */}
            {fact === 1 || fact === 2 ? (
              <Skeleton className="h-3 w-12" />
            ) : null}
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-4">
        <SlidingBarSkeleton
          labels={SESSION_PANEL_TABS.map((tab) => SESSION_PANEL_TAB_WORDS[tab])}
        />
        <ActivityLogSkeleton showSession={false} compact />
      </div>
    </div>
  </div>
);

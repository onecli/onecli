import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TrailSkeleton } from "@/lib/screens/skeletons/trail-skeleton";
import { SessionServicesSkeleton } from "./session-services-skeleton";
import { SESSION_TABS, SESSION_TAB_WORDS } from "./session-tab-words";

/** The header's facts after the state, as short bars that wrap as the
 *  words do: one line on a wide screen, three on a phone. */
const FACT_WIDTHS = ["w-28", "w-32", "w-56", "w-28"];

/**
 * A session while it loads, shaped like `SessionScreen` on its first tab:
 * the trail, the tile and name with its state, its line of facts and its
 * two buttons, the tabs with their words, the Add service button's place
 * and the list's own skeleton (the one it draws while it loads).
 */
export const SessionScreenSkeleton = () => (
  <ScreenSkeleton label="Loading agent session">
    <div className="flex flex-col gap-2">
      <TrailSkeleton />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-3">
            <Skeleton className="size-9 shrink-0 rounded-none" />
            <Skeleton className="h-7 w-48 max-w-full" />
            <Skeleton className="h-5 w-10" />
          </div>
          <Skeleton className="h-5 w-56 max-w-full" />
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {FACT_WIDTHS.map((width, fact) => (
              <Skeleton key={fact} className={cn("h-5", width)} />
            ))}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Skeleton className="h-9 w-24" />
          <Skeleton className="h-9 w-32" />
        </div>
      </div>
    </div>
    <div className="flex flex-col gap-4">
      <div
        aria-hidden="true"
        className="border-input flex h-8 w-fit items-center overflow-hidden border"
      >
        {SESSION_TABS.map((tab) => (
          <span
            key={tab}
            className="border-input text-muted-foreground flex h-full items-center px-3 text-[13px] font-medium not-first:border-l"
          >
            {SESSION_TAB_WORDS[tab]}
          </span>
        ))}
      </div>
      <div className="flex flex-col gap-3">
        <div aria-hidden="true" className="flex justify-end">
          <Skeleton className="h-8 w-28" />
        </div>
        <SessionServicesSkeleton />
      </div>
    </div>
  </ScreenSkeleton>
);

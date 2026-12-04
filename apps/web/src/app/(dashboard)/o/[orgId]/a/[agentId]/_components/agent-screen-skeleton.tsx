import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TrailSkeleton } from "@/lib/screens/skeletons/trail-skeleton";
import { AgentPermissionsSkeleton } from "./agent-permissions-skeleton";
import {
  AGENT_TABS,
  AGENT_TAB_WORDS,
  PERMISSIONS_HINT,
} from "./agent-tab-words";

/** The header's facts after the name, as short bars that wrap as the
 *  words do: one line on a wide screen, three on a phone. */
const FACT_WIDTHS = ["w-28", "w-24", "w-56", "w-36", "w-24"];

/**
 * An agent while it loads, shaped like `AgentScreen` on its first tab:
 * the trail, the tile and name with its line of facts and the menu, the
 * segmented tabs with their words and the Permissions hint, and the
 * list's own skeleton (the one it draws while it loads).
 */
export const AgentScreenSkeleton = () => (
  <ScreenSkeleton label="Loading agent">
    <div className="flex flex-col gap-2">
      <TrailSkeleton />
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-3">
            <Skeleton className="size-9 shrink-0 rounded-none" />
            <Skeleton className="h-7 w-48 max-w-full" />
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {FACT_WIDTHS.map((width, fact) => (
              <Skeleton key={fact} className={cn("h-5", width)} />
            ))}
          </div>
        </div>
        <Skeleton className="size-8 shrink-0 rounded-md" />
      </div>
    </div>
    <div className="flex flex-col gap-4">
      <div
        aria-hidden="true"
        className="flex flex-wrap items-center justify-between gap-3"
      >
        <div className="border-input flex h-8 w-fit items-center overflow-hidden rounded-md border">
          {AGENT_TABS.map((tab) => (
            <span
              key={tab}
              className="border-input text-muted-foreground flex h-full items-center px-3 text-[13px] font-medium not-first:border-l"
            >
              {AGENT_TAB_WORDS[tab]}
            </span>
          ))}
        </div>
        <span className="text-muted-foreground text-sm">
          {PERMISSIONS_HINT}
        </span>
      </div>
      <AgentPermissionsSkeleton />
    </div>
  </ScreenSkeleton>
);

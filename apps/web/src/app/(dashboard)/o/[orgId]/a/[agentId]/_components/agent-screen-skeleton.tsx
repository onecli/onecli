import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";
import { TrailSkeleton } from "@/lib/screens/skeletons/trail-skeleton";
import { AGENT_TABS, AGENT_TAB_WORDS } from "./agent-tab-words";

/**
 * An agent while it loads, shaped like `AgentScreen`: the trail, the tile
 * and name with its line of facts and the menu, the segmented tabs with
 * their words, and the list.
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
          <Skeleton className="h-5 w-80 max-w-full" />
        </div>
        <Skeleton className="size-8 shrink-0 rounded-md" />
      </div>
    </div>
    <div className="flex flex-col gap-4">
      <div
        aria-hidden="true"
        className="border-input flex h-8 w-fit items-center overflow-hidden rounded-md border"
      >
        {AGENT_TABS.map((tab) => (
          <span
            key={tab}
            className="border-input text-muted-foreground flex h-full items-center px-3 text-[13px] font-medium not-first:border-l"
          >
            {AGENT_TAB_WORDS[tab]}
          </span>
        ))}
      </div>
      <TableSkeleton />
    </div>
  </ScreenSkeleton>
);

import { Skeleton } from "@onecli/ui/components/skeleton";
import { VAULT_TABS } from "@/lib/navigation";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TabBarSkeleton } from "@/lib/screens/skeletons/tab-bar-skeleton";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";
import { TrailSkeleton } from "@/lib/screens/skeletons/trail-skeleton";
import { VAULT_TAB_WORDS } from "./vault-tab-words";

/**
 * A vault while it loads, shaped like `VaultScreen`: the trail, the tile
 * and name with the menu and Add item, the tab bar with its words, and the
 * list. The route's `loading.tsx`, the page's Suspense fallback and the
 * screen's own first read all draw this one picture.
 */
export const VaultScreenSkeleton = () => (
  <ScreenSkeleton label="Loading vault">
    <div className="flex flex-col gap-2">
      <TrailSkeleton />
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <Skeleton className="size-9 shrink-0 rounded-md" />
          <Skeleton className="h-6 w-44 max-w-full" />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Skeleton className="size-8 rounded-md" />
          <Skeleton className="h-9 w-28 rounded-md" />
        </div>
      </div>
    </div>
    <div className="flex flex-col gap-4">
      <TabBarSkeleton labels={VAULT_TABS.map((tab) => VAULT_TAB_WORDS[tab])} />
      {/* As wide as the items table, at most. */}
      <div className="w-full max-w-[60rem]">
        <TableSkeleton rows={4} />
      </div>
    </div>
  </ScreenSkeleton>
);

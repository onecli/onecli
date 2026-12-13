import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { SessionListSkeleton } from "@/lib/screens/sessions/session-list-skeleton";

/**
 * A vault's Agent sessions while it loads, shaped like
 * `VaultSessionsScreen`: the title, then the list's own skeleton with New
 * agent session beside the search.
 */
export const VaultSessionsSkeleton = () => (
  <ScreenSkeleton label="Loading agent sessions">
    <PageHeader title="Agent sessions" />
    <SessionListSkeleton
      canStartAgain
      // New agent session: the whole row on a phone, as the button is.
      toolbarEnd={<Skeleton className="h-8 w-full shrink-0 sm:w-42" />}
    />
  </ScreenSkeleton>
);

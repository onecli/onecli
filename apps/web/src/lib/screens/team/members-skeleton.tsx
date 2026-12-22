import { Plus } from "lucide-react";
import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TEAM_SEARCH_CLASS } from "@/lib/screens/team/team-classes";
import { TeamRowsSkeleton } from "@/lib/screens/team/team-rows-skeleton";

/**
 * Settings > Team while the page loads, shaped like it: the real title
 * with Invite at its own size, the Members and Pending tabs, the search,
 * then the people's rows as the list draws them while they load.
 */
export const MembersSkeleton = () => (
  <ScreenSkeleton label="Loading members" className="flex-1">
    <PageHeader
      title="Team"
      action={<ButtonSkeleton label="Invite" icon={Plus} />}
    />
    <div aria-hidden="true" className="flex flex-col gap-3">
      <SlidingBarSkeleton labels={["Members", "Pending"]} />
      <Skeleton className={cn("h-9", TEAM_SEARCH_CLASS)} />
      <TeamRowsSkeleton />
    </div>
  </ScreenSkeleton>
);

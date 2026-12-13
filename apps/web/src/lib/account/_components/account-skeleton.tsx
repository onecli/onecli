import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";

/** One profile section's heading while it loads. */
const SectionHeadSkeleton = () => (
  <div aria-hidden="true" className="flex flex-col gap-1">
    <Skeleton className="h-4 w-20" />
    <Skeleton className="h-4 w-64 max-w-full" />
  </div>
);

/**
 * `/account` while it loads, shaped like `AccountProfilePage`: its real
 * header (it never changes), then the sections' cards.
 */
export const AccountSkeleton = () => (
  <ScreenSkeleton label="Loading your account">
    <PageHeader
      title="Account"
      description="How you appear to teammates and agents."
    />
    <section aria-hidden="true" className="flex flex-col gap-3">
      <SectionHeadSkeleton />
      <Skeleton className="h-40 w-full rounded-xl" />
    </section>
    <section aria-hidden="true" className="flex flex-col gap-3">
      <SectionHeadSkeleton />
      <Skeleton className="h-24 w-full rounded-xl" />
    </section>
  </ScreenSkeleton>
);

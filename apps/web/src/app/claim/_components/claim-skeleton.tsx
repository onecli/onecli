import { Skeleton } from "@onecli/ui/components/skeleton";
import { PageCard } from "@/lib/components/page-card";

/** The claim page's shape: its title, then the card with the code to
 *  compare, the folded details and the button. */
export const ClaimSkeleton = () => (
  <div aria-busy="true" className="flex flex-col gap-6">
    <span className="sr-only">Loading</span>
    <Skeleton className="h-8 w-56" aria-hidden="true" />
    <PageCard aria-hidden="true" className="flex flex-col">
      <div className="flex flex-col items-center gap-3 border-b px-5 py-6">
        <Skeleton className="h-4 w-52 max-w-full" />
        <Skeleton className="h-9 w-60 max-w-full" />
        <Skeleton className="h-3 w-72 max-w-full" />
      </div>
      <div className="flex min-h-11 items-center border-b px-5">
        <Skeleton className="h-4 w-28" />
      </div>
      <div className="p-5">
        <Skeleton className="h-10 w-full" />
      </div>
    </PageCard>
  </div>
);

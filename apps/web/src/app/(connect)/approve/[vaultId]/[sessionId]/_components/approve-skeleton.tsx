import { Skeleton } from "@onecli/ui/components/skeleton";
import { PageCard } from "@/lib/components/page-card";
import { ApproveMain } from "./approve-main";
import { CardPart } from "./card-part";

/**
 * The page while it finds its vault and reads what waits, in the card's
 * own shape: the small title, then the app's mark with what the request
 * does and the time left, what it makes, who asks, the request's own line,
 * and Deny and Approve side by side. Each bar keeps its line's height, so
 * the top does not move when the card lands.
 */
export const ApproveSkeleton = () => (
  <ApproveMain aria-busy="true" className="gap-3">
    <span className="sr-only">Loading</span>
    <Skeleton className="my-0.5 h-4 w-36" aria-hidden="true" />
    <PageCard aria-hidden="true">
      <CardPart className="flex items-start gap-3 border-b">
        <Skeleton className="size-11 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-4">
            <Skeleton className="my-0.5 h-5 w-40" />
            <Skeleton className="h-4 w-20" />
          </div>
          <Skeleton className="my-0.5 h-4 w-28" />
        </div>
      </CardPart>
      <CardPart className="flex flex-col gap-3">
        <Skeleton className="my-0.5 h-5 w-3/4" />
        <Skeleton className="h-24 w-full" />
      </CardPart>
      <CardPart className="border-t py-3">
        <Skeleton className="h-4 w-56 max-w-full" />
      </CardPart>
      <div className="flex h-10 items-center border-t px-5 pointer-coarse:h-11">
        <Skeleton className="h-4 w-28" />
      </div>
      <CardPart className="grid grid-cols-2 gap-2.5 border-t">
        <Skeleton className="h-10 pointer-coarse:h-11" />
        <Skeleton className="h-10 pointer-coarse:h-11" />
      </CardPart>
    </PageCard>
  </ApproveMain>
);

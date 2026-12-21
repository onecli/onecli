import { Skeleton } from "@onecli/ui/components/skeleton";
import { ConnectMain } from "@/app/(connect)/_components/connect-main";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { PageCard } from "@/lib/components/page-card";

/**
 * The page while it finds its vault and reads what waits, in the card's
 * own shape: the title, then who asks (the mark and three lines), what it
 * does, the request, the time left, then Deny and Approve over the one
 * line under them. Each bar keeps its line's height, so nothing moves when
 * the card lands.
 */
export const ApproveSkeleton = () => (
  <ConnectMain aria-busy="true">
    <span className="sr-only">Loading</span>
    <Skeleton className="my-1 h-6 w-56" aria-hidden="true" />
    <PageCard aria-hidden="true">
      <div className="flex items-center gap-3 border-b px-5 py-4">
        <Skeleton className="size-9 shrink-0" />
        <div className="flex flex-col gap-0.5">
          <Skeleton className="my-0.5 h-4 w-40" />
          <Skeleton className="my-0.5 h-3 w-32" />
          <Skeleton className="my-0.5 h-3 w-24" />
        </div>
      </div>
      <div className="flex flex-col gap-4 p-5">
        <Skeleton className="my-1 h-5 w-48" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="my-0.5 h-4 w-28" />
      </div>
      <div className="bg-muted/40 flex flex-col gap-3 border-t px-5 py-4">
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <ButtonSkeleton label="Deny" outline className="max-sm:h-11" />
          <ButtonSkeleton label="Approve" className="max-sm:h-11" />
        </div>
        <Skeleton className="my-0.5 h-3 w-64 max-w-full" />
      </div>
    </PageCard>
  </ConnectMain>
);

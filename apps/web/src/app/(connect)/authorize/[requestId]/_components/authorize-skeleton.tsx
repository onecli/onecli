import { Skeleton } from "@onecli/ui/components/skeleton";
import { ConnectMain } from "@/app/(connect)/_components/connect-main";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { PageCard } from "@/lib/components/page-card";

const SERVICE_ROWS = [0, 1, 2];

/**
 * The page while the request is read, in the card's own shape: the title,
 * then which app asks (the mark and two lines), the vault's row, the
 * services, the end's row, then Deny and Approve over the one line under
 * them. Each bar keeps its line's height, so nothing moves when the card
 * lands.
 */
export const AuthorizeSkeleton = () => (
  <ConnectMain aria-busy="true">
    <span className="sr-only">Loading</span>
    <Skeleton className="my-1 h-6 w-64 max-w-full" aria-hidden="true" />
    <PageCard aria-hidden="true">
      <div className="flex items-center gap-3 border-b px-5 py-4">
        <Skeleton className="size-9 shrink-0" />
        <div className="flex flex-col gap-0.5">
          <Skeleton className="my-0.5 h-4 w-32" />
          <Skeleton className="my-0.5 h-3 w-48" />
        </div>
      </div>
      <div className="flex flex-col gap-5 p-5">
        <div className="flex items-center justify-between gap-4">
          <Skeleton className="h-4 w-12" />
          <Skeleton className="h-9 w-56" />
        </div>
        <div className="flex flex-col gap-2">
          <Skeleton className="my-0.5 h-4 w-16" />
          <div className="flex flex-col gap-3 border p-3">
            {SERVICE_ROWS.map((row) => (
              <div key={row} className="flex items-center gap-3">
                <Skeleton className="size-4 rounded-none" />
                <Skeleton className="h-4 w-40" />
              </div>
            ))}
          </div>
        </div>
        <div className="flex items-center justify-between gap-4">
          <Skeleton className="h-4 w-12" />
          <Skeleton className="h-9 w-56" />
        </div>
      </div>
      <div className="bg-muted/40 flex flex-col gap-3 border-t px-5 py-4">
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <ButtonSkeleton label="Deny" outline className="max-sm:h-11" />
          <ButtonSkeleton label="Approve" className="max-sm:h-11" />
        </div>
        <Skeleton className="my-0.5 h-3 w-72 max-w-full" />
      </div>
    </PageCard>
  </ConnectMain>
);

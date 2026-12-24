import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";

/** How Read and Write stand together, shared with their stand-in. */
export const ACCESS_PAIR_CLASS =
  "inline-flex flex-col gap-1 align-middle @lg:flex-row @lg:gap-2";

/** `PermissionAccess` while its row loads: a mark and a word, twice. */
export const PermissionAccessSkeleton = () => (
  <div aria-hidden="true" className={cn(ACCESS_PAIR_CLASS, "py-1.5")}>
    <Skeleton className="my-0.5 h-4 w-16" />
    <Skeleton className="my-0.5 h-4 w-16" />
  </div>
);

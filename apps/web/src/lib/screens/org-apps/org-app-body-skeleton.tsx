import { Skeleton } from "@onecli/ui/components/skeleton";

/** One app's page under its trail while it loads: the title over its
 *  line, as `PageHeader` draws them, then the card. */
export const OrgAppBodySkeleton = () => (
  <div aria-hidden="true" className="flex flex-col gap-6">
    <div className="flex flex-col gap-1">
      <span className="flex h-7 items-center">
        <Skeleton className="h-6 w-48" />
      </span>
      <span className="flex h-5 items-center">
        <Skeleton className="h-4 w-80 max-w-full" />
      </span>
    </div>
    <Skeleton className="h-72 w-full rounded-lg" />
  </div>
);

import { Skeleton } from "@onecli/ui/components/skeleton";

const ROWS = [0, 1, 2];

/** The rules while they load: three rows. The tab's first read and its
 *  skeleton draw this same picture. */
export const OrgRulesListSkeleton = () => (
  <div aria-hidden="true" className="flex flex-col gap-2">
    {ROWS.map((row) => (
      <Skeleton key={row} className="h-12 w-full" />
    ))}
  </div>
);

import { Skeleton } from "@onecli/ui/components/skeleton";
import { PLOT_HEIGHT } from "./overview-requests";

/** The requests chart while it loads: the plot at its own height, and a
 *  bar where the totals by result go. */
export const RequestsChartSkeleton = () => (
  <div aria-busy="true" className="flex flex-col gap-3">
    <Skeleton className="w-full" style={{ height: PLOT_HEIGHT }} />
    <Skeleton className="h-4 w-2/3" />
    <span className="sr-only">Loading requests</span>
  </div>
);

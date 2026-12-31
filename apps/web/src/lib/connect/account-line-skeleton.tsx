import { Skeleton } from "@onecli/ui/components/skeleton";

/** The line that names an account, while the API is asked whose it is: as
 *  tall as the name, so nothing moves when it lands. */
export const AccountLineSkeleton = () => (
  <Skeleton className="my-0.5 h-4 w-40" />
);

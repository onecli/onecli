import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";

export interface TextLineSkeletonProps {
  /** The words' text classes (`text-xs`, ...): the line takes their
   *  height. Left out, it inherits the parent's. */
  text?: string;
  /** The placeholder's width class. */
  width: string;
}

/** A line of words while they load: as tall as the words would be, with
 *  the placeholder over it, so nothing moves when they land. */
export const TextLineSkeleton = ({ text, width }: TextLineSkeletonProps) => (
  <span className={cn("relative block", text)}>
    {"\u00a0"}
    <Skeleton className={cn("absolute inset-y-0.5 left-0", width)} />
  </span>
);

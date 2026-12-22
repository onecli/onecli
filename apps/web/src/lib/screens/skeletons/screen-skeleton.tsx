import { cn } from "@onecli/ui/lib/utils";
import { SkeletonScope } from "./skeleton-scope";

export interface ScreenSkeletonProps extends React.ComponentProps<"div"> {
  /** What a screen reader hears while the page loads, e.g. "Loading vault". */
  label: string;
}

/**
 * The frame every page skeleton draws in: the page column's own gap, busy
 * for assistive tech, with one spoken line saying what is on its way. The
 * shapes inside are the page's (`TrailSkeleton`,
 * `TableSkeleton`, real titles), so the page lands without a jump. What
 * it holds knows it is a skeleton (`useInSkeleton`): a real title's "?"
 * waits for the page to open its note by itself.
 */
export const ScreenSkeleton = ({
  label,
  className,
  children,
  ...props
}: ScreenSkeletonProps) => (
  <div
    aria-busy="true"
    className={cn("flex flex-col gap-6", className)}
    {...props}
  >
    <span className="sr-only">{label}</span>
    <SkeletonScope>{children}</SkeletonScope>
  </div>
);

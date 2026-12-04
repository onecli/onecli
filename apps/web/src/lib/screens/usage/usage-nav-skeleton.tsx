export interface UsageNavSkeletonProps {
  /** The page loading: its word carries the marker. */
  current: "usage" | "activity";
}

const PAGES = [
  { page: "usage", label: "Dashboard" },
  { page: "activity", label: "Activity" },
] as const;

/**
 * Dashboard | Activity while its page loads: `UsageNav`'s words, spacing
 * and marker, inert (the filters it carries are the page's to read).
 */
export const UsageNavSkeleton = ({ current }: UsageNavSkeletonProps) => (
  <div
    aria-hidden="true"
    className="flex w-fit shrink-0 justify-start gap-4 border-b"
  >
    {PAGES.map(({ page, label }) => (
      <span
        key={page}
        className={
          page === current
            ? "text-foreground relative px-1 pb-2.5 text-sm font-medium after:bg-brand after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-none"
            : "text-muted-foreground px-1 pb-2.5 text-sm font-medium"
        }
      >
        {label}
      </span>
    ))}
  </div>
);

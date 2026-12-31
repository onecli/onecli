import { Skeleton } from "@onecli/ui/components/skeleton";
import { TextLineSkeleton } from "@/lib/components/text-line-skeleton";

/**
 * The account button at the sidebar's foot while `GET /v2/me` loads: its
 * box (the 1px border, 8px above and below), the initials, and the name
 * over the organization, each line as tall as its words, so the footer
 * does not grow when the button lands. Hidden from a screen reader: the
 * caller says it is loading.
 */
export const ScreensAccountMenuSkeleton = () => (
  <div
    aria-hidden="true"
    className="border-sidebar-border bg-background flex items-center gap-2 rounded-md border p-2 text-sm group-data-[collapsible=icon]:border-0"
  >
    <Skeleton className="size-8 shrink-0 rounded-full" />
    <span className="grid min-w-0 flex-1 leading-tight group-data-[collapsible=icon]:hidden">
      <TextLineSkeleton width="w-24" />
      <TextLineSkeleton text="text-xs" width="w-16" />
    </span>
  </div>
);

import { Skeleton } from "@onecli/ui/components/skeleton";

/**
 * A vault connect while it reads what the link asks for, in the connect
 * card's own shape: the two marks, the title, the body, then the footer.
 * Each bar keeps its line's height, so nothing moves when the card lands.
 */
export const ConnectCardSkeleton = () => (
  <div
    aria-busy="true"
    className="w-full max-w-md overflow-hidden rounded-2xl border bg-card shadow-lg"
  >
    <span className="sr-only">Loading</span>
    <div
      aria-hidden="true"
      className="flex flex-col items-center gap-6 bg-gradient-to-b from-muted/60 to-card px-8 pt-12 pb-8"
    >
      <div className="flex items-center gap-5">
        <Skeleton className="size-14 rounded-2xl" />
        <div className="w-8" />
        <Skeleton className="size-14 rounded-2xl" />
      </div>
      <div className="flex flex-col items-center gap-1">
        <Skeleton className="my-1 h-5 w-56" />
        <Skeleton className="my-1 h-5 w-40" />
      </div>
    </div>
    <div aria-hidden="true" className="flex flex-col gap-3 px-8 pt-4 pb-8">
      <Skeleton className="my-0.5 h-4 w-24" />
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-9 w-full" />
    </div>
    <div
      aria-hidden="true"
      className="flex items-center justify-center border-t px-8 py-4"
    >
      <Skeleton className="my-0.5 h-3 w-28" />
    </div>
  </div>
);

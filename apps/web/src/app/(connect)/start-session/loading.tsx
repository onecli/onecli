import { Skeleton } from "@onecli/ui/components/skeleton";

/** The code page's shape: its title and line, the three steps, the card
 *  with the code field and Continue. */
export default function Loading() {
  return (
    <main aria-busy="true" className="flex w-full max-w-lg flex-col gap-6">
      <span className="sr-only">Loading</span>
      <div className="flex flex-col gap-2" aria-hidden="true">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-4 w-56" />
      </div>
      <Skeleton className="h-5 w-72" aria-hidden="true" />
      <div
        aria-hidden="true"
        className="flex flex-col gap-5 rounded-lg border bg-card p-5"
      >
        <div className="flex flex-col gap-2">
          <Skeleton className="h-4 w-12" />
          <Skeleton className="h-11 w-full" />
        </div>
        <Skeleton className="h-9 w-24 self-end" />
      </div>
    </main>
  );
}

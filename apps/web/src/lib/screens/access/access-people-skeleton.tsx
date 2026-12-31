import { Skeleton } from "@onecli/ui/components/skeleton";

const ROWS = [0, 1, 2];

/**
 * The people of a vault's Access page while they load: a card of rows
 * shaped like `AccessPersonRow` (initials, name over email, a way in), so
 * the list lands where its skeleton stood. The page's skeleton and the
 * list's own wait draw this same picture.
 */
export const AccessPeopleSkeleton = () => (
  <ul aria-hidden="true" className="bg-card divide-y rounded-lg border">
    {ROWS.map((row) => (
      <li
        key={row}
        className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
      >
        <Skeleton className="size-8 shrink-0 rounded-full" />
        <div className="flex min-w-0 flex-1 basis-40 flex-col gap-1 py-0.5">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-3 w-44 max-w-full" />
        </div>
        <Skeleton className="h-5 w-16" />
      </li>
    ))}
  </ul>
);

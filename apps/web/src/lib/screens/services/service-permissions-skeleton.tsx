import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";

export interface ServicePermissionsSkeletonProps {
  isKey: boolean;
  inSheet: boolean;
  /** How many of the app's tools read and how many write, from the counts
   *  its list row carries. */
  reads: number;
  writes: number;
  /** The app has enough tools for the search field over them. */
  searchable: boolean;
}

interface LoadingSection {
  id: string;
  rows: number;
  /** The header has the menu that sets the whole group. */
  menu: boolean;
}

/**
 * The sections an app with these tools lands as. The last one, for other
 * requests, has a row at least. A second, where the app takes two levels
 * for them, comes last and moves nothing.
 */
const sectionsOf = (reads: number, writes: number): LoadingSection[] => [
  ...[
    { id: "read", rows: reads, menu: true },
    { id: "write", rows: writes, menu: true },
  ].filter(({ rows }) => rows > 0),
  { id: "other", rows: 1, menu: false },
];

/**
 * The permissions while they are on their way, in the shape they take: for a
 * key its one line with the control, for an app the search field when it gets
 * one, its groups of tools (`PermissionGroup`, `PermissionToolRow`) and the
 * section for every other request. What is under a tool moves by a line when
 * the tool's description wraps, and by nothing else.
 */
export const ServicePermissionsSkeleton = ({
  isKey,
  inSheet,
  reads,
  writes,
  searchable,
}: ServicePermissionsSkeletonProps) => (
  <>
    <span className="sr-only">Loading permissions</span>
    {isKey ? (
      <div
        aria-hidden="true"
        className={cn(
          "flex items-center justify-between gap-3",
          inSheet ? "py-1" : "px-3 py-3",
        )}
      >
        <Skeleton className="h-4 w-52 max-w-full" />
        <Skeleton className="h-8 w-24 shrink-0" />
      </div>
    ) : (
      <div aria-hidden="true" className={cn("space-y-6", !inSheet && "p-3")}>
        {searchable ? <Skeleton className="h-8 w-full" /> : null}
        {sectionsOf(reads, writes).map(({ id, rows, menu }) => (
          <div key={id}>
            <div className="border-b pb-2">
              <div
                className={cn(
                  "flex items-center justify-between gap-3",
                  menu ? "h-7" : "h-5",
                )}
              >
                <Skeleton className="h-4 w-28" />
                {menu ? <Skeleton className="h-4 w-20" /> : null}
              </div>
            </div>
            <div className="divide-y">
              {Array.from({ length: rows }, (_, row) => (
                <div
                  key={row}
                  data-testid="loading-row"
                  className="flex items-start justify-between gap-4 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <span className="flex h-6 items-center">
                      <Skeleton className="h-4 w-32" />
                    </span>
                    <span className="mt-0.5 flex h-4 items-center">
                      <Skeleton className="h-3 w-56 max-w-full" />
                    </span>
                  </div>
                  <Skeleton className="-mt-1.5 h-8 w-24 shrink-0" />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    )}
  </>
);

import type { ReactNode } from "react";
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
  /** The note over the tools is coming: the connection lacks a permission. */
  note?: boolean;
  /** What the note will offer on its right. Not seen or pressed here: it
   *  gives its place the size it lands with. */
  noteAction?: ReactNode;
  /** The connection can use none of the app's tools: only the note lands. */
  noneUsable?: boolean;
  /** Which part of the app agents reach. The thing itself: it draws its own
   *  loading and reads beside the permissions. Not pressed here, as what a
   *  press opens would close when the permissions land. */
  limit?: ReactNode;
  /** The line on what the plan locks is coming (`FeatureLockNote`). */
  lockNote?: boolean;
}

/** The place of `FeatureLockNote`: one line, at the height it lands with. */
const LOCK_NOTE = (
  <div data-testid="loading-lock-note" className="flex h-5 items-center">
    <Skeleton className="h-4 w-72 max-w-full" />
  </div>
);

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
const sectionsOf = (
  reads: number,
  writes: number,
  noneUsable: boolean,
): LoadingSection[] =>
  [
    { id: "read", rows: reads, menu: true },
    { id: "write", rows: writes, menu: true },
    { id: "other", rows: noneUsable ? 0 : 1, menu: false },
  ].filter(({ rows }) => rows > 0);

/**
 * The permissions while they are on their way, in the shape they take: for a
 * key its one line with the control, for an app the note when something is
 * missing (`MissingPermissionsNote`), what limits it (`limit`), the search
 * field when it gets one, its groups of tools (`PermissionGroup`, `PermissionToolRow`) and the section
 * for every other request. Both have the line on what the plan locks, when it
 * locks something. What is under a note or a tool moves by a line when its
 * words wrap, and by nothing else.
 */
export const ServicePermissionsSkeleton = ({
  isKey,
  inSheet,
  reads,
  writes,
  searchable,
  note = false,
  noteAction,
  noneUsable = false,
  limit,
  lockNote = false,
}: ServicePermissionsSkeletonProps) => (
  <>
    <span className="sr-only">Loading permissions</span>
    {isKey ? (
      <div
        aria-hidden="true"
        className={cn("flex flex-col gap-3", inSheet ? "py-1" : "px-3 py-3")}
      >
        <div className="flex items-center justify-between gap-3">
          <Skeleton className="h-4 w-52 max-w-full" />
          <Skeleton className="h-8 w-24 shrink-0" />
        </div>
        {lockNote ? LOCK_NOTE : null}
      </div>
    ) : (
      <div aria-hidden="true" className={cn("space-y-6", !inSheet && "p-3")}>
        {note ? (
          <div
            data-testid="loading-note"
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border px-3 py-2.5"
          >
            <div className="min-w-0 flex-1 basis-60">
              <span className="flex h-5 items-center">
                <Skeleton className="h-4 w-64 max-w-full" />
              </span>
              <span className="flex h-4 items-center">
                <Skeleton className="h-3 w-48 max-w-full" />
              </span>
            </div>
            {noteAction ? (
              <Skeleton className="shrink-0 *:invisible">{noteAction}</Skeleton>
            ) : null}
          </div>
        ) : null}
        {/* Most apps have none, and then it takes no room. */}
        <div inert className="empty:hidden">
          {limit}
        </div>
        {lockNote && !noneUsable ? LOCK_NOTE : null}
        {searchable ? <Skeleton className="h-8 w-full" /> : null}
        {sectionsOf(reads, writes, noneUsable).map(({ id, rows, menu }) => (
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

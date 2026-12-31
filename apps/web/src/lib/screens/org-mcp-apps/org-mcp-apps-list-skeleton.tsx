import { Skeleton } from "@onecli/ui/components/skeleton";
import { OTHER_APPS_LINE } from "./mcp-app-words";

/** One row a chat app OneCLI knows. */
const KNOWN_ROWS = [0, 1, 2, 3, 4];

/** The switches while they load: rows as tall as `OrgMcpAppRow`'s. The
 *  last one has the line Other apps has under its name, its own words
 *  drawn as bars, so they wrap where the line will on a narrow screen and
 *  the row keeps its height. The tab's first read and its skeleton draw
 *  this same picture. */
export const OrgMcpAppsListSkeleton = () => (
  <div
    aria-hidden="true"
    className="bg-card divide-y overflow-hidden rounded-lg border"
  >
    {KNOWN_ROWS.map((row) => (
      <div key={row} className="flex items-center gap-3 px-4 py-3">
        <Skeleton className="h-5 w-32" />
        <Skeleton className="ml-auto h-5 w-8 rounded-full" />
      </div>
    ))}
    <div className="flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex h-5 items-center">
          <Skeleton className="h-4 w-32" />
        </div>
        <div className="text-xs text-pretty select-none" translate="no">
          <Skeleton className="inline box-decoration-clone text-transparent">
            {OTHER_APPS_LINE}
          </Skeleton>
        </div>
      </div>
      <Skeleton className="h-5 w-8 rounded-full" />
    </div>
  </div>
);

import { hashKey, type QueryKey } from "@tanstack/react-query";

/**
 * `keepPreviousData`, kept inside one scope: a list keeps its last page on
 * screen while the next search or page loads, but only when that page was
 * read under `root` (the organization's `queryKeys.v2.root()`). A component
 * that outlives a switch of organization (the sidebar) shows the new
 * organization's loading state, never the old organization's rows.
 */
export const keepPreviousWithin =
  (root: QueryKey) =>
  <T>(
    previous: T | undefined,
    previousQuery: { queryKey: QueryKey } | undefined,
  ): T | undefined =>
    previousQuery &&
    hashKey(previousQuery.queryKey.slice(0, root.length)) === hashKey(root)
      ? previous
      : undefined;

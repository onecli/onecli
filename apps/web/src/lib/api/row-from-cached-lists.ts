import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { V2Page } from "./v2-client";

/**
 * A row the person has already seen in a list, by id: the first paint of
 * the page that row opens. A vault card, a session row or a service row
 * carries most of what its own page shows first (the name, the counts), so
 * the page can draw its header on the click while its own read comes back.
 *
 * For `placeholderData` only: the page's own read always runs, and it is
 * what the page keeps (and what a refusal answers with). Every cached
 * page under `listsKey` is searched; an entry that is not a page of rows
 * (a detail, or a list paged another way) is skipped.
 */
export const rowFromCachedLists = <T extends { id: string }>(
  queryClient: QueryClient,
  listsKey: QueryKey,
  id: string,
): T | undefined => {
  if (!id) return undefined;
  for (const [, page] of queryClient.getQueriesData<V2Page<T>>({
    queryKey: listsKey,
  })) {
    if (!Array.isArray(page?.data)) continue;
    const row = page.data.find((entry) => entry.id === id);
    if (row) return row;
  }
  return undefined;
};

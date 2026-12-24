"use client";

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { usePageVisible } from "@/hooks/use-page-visible";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { refreshReads } from "@/lib/live/reads-to-refresh";
import { watchChanges } from "@/lib/live/watch-changes";
import { useApiScope } from "@/providers/api-scope-provider";

/**
 * Keeps the screens of the organization on display live: while the page is
 * on show, one stream (`GET /v2/changes`) says which reads changed, and
 * they are read again (`lib/live/reads-to-refresh.ts`). Called once, by the
 * organization's layout, for every screen under it.
 *
 * Only while the page shows: a hidden tab holds no connection, so a
 * browser's few connections to one server are never used up by tabs nobody
 * looks at. Coming back opens the stream again, and its first notice
 * brings the screen up to date.
 *
 * An effect, and no fetching of data into state: it keeps a connection
 * open and marks cached reads stale. React Query still does every read.
 */
export const useLiveChanges = (): void => {
  const queryClient = useQueryClient();
  const queryKeys = useQueryKeys();
  const { organizationId } = useApiScope();
  const visible = usePageVisible();

  useEffect(() => {
    if (!organizationId || !visible) return;
    const watching = new AbortController();
    void watchChanges({
      organizationId,
      signal: watching.signal,
      onNotice: (notice) => refreshReads(queryClient, queryKeys, notice),
    });
    return () => watching.abort();
  }, [organizationId, visible, queryClient, queryKeys]);
};

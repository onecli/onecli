"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { ApiScopeProvider } from "./api-scope-provider";

/** How long an answer counts as fresh: a second reader of the same key
 *  within it (a page under a screen that started its read) asks nothing. */
export const QUERY_STALE_MS = 30_000;

export const QueryProvider = ({ children }: { children: ReactNode }) => {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: QUERY_STALE_MS,
            retry: 1,
            refetchOnWindowFocus: true,
          },
        },
      }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      {/* The organization every query key and request below names. */}
      <ApiScopeProvider>{children}</ApiScopeProvider>
    </QueryClientProvider>
  );
};

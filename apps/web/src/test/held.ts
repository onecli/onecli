import type { QueryClient } from "@tanstack/react-query";

/** Everything the client holds, queries and mutations, as one text: what
 *  a test searches for a secret that must not be kept. */
export const held = (client: QueryClient): string =>
  JSON.stringify({
    queries: client
      .getQueryCache()
      .getAll()
      .map((query) => ({ key: query.queryKey, state: query.state })),
    mutations: client
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state),
  });

import {
  QueryClient,
  QueryClientProvider,
  type QueryKey,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { QueryKeys } from "@/lib/api/keys";

/**
 * For the tests of the write hooks: which reads a write makes stale. One
 * query is seeded under each root a write could touch, the write runs,
 * and the names of the stale ones come back sorted. A test then lists
 * them whole, so a write that stops marking one, or starts marking
 * another, fails it.
 */

/** One read under each root, by a name a test can list. */
const seededReads = (keys: QueryKeys["v2"]): Record<string, QueryKey> => ({
  "access requests": [...keys.accessRequests.root(), "seed"],
  activity: [...keys.activity.root(), "seed"],
  "api keys": [...keys.apiKeys.root(), "seed"],
  approvals: [...keys.approvals.root(), "seed"],
  identities: [...keys.identities.root(), "seed"],
  permissions: [...keys.permissions.root(), "seed"],
  services: [...keys.services.root(), "seed"],
  "session s1": keys.agentSessions.detail("s1"),
  "sessions lists": [...keys.agentSessions.lists(), "seed"],
  usage: [...keys.usage.root(), "seed"],
  vaults: [...keys.vaults.root(), "seed"],
});

export const setupClient = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

/**
 * Seeds the reads, runs `write`, and names the reads that are stale.
 * `keys`: the test's own (`queryKeysFor({}).v2`, the keys of a page that
 * names no scope, which is what a hook rendered alone uses).
 */
export const staleAfter = async (
  client: QueryClient,
  keys: QueryKeys["v2"],
  write: () => Promise<unknown>,
): Promise<string[]> => {
  const seeded = seededReads(keys);
  for (const key of Object.values(seeded))
    client.setQueryData(key, { seeded: 1 });
  try {
    await write();
  } catch {
    // A refusal is the caller's to show: what went stale is read below.
  }
  return Object.entries(seeded)
    .filter(([, key]) => client.getQueryState(key)?.isInvalidated)
    .map(([name]) => name)
    .sort();
};

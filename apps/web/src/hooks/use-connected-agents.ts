"use client";

import { useEffect, useState } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { keepPreviousWithin } from "@/lib/api/keep-previous";
import type { QueryKeys } from "@/lib/api/keys";
import { rowFromCachedLists } from "@/lib/api/row-from-cached-lists";
import {
  disconnect,
  get,
  list,
  listMine,
  rename,
  type ConnectedAgent,
} from "@/lib/api/v2-agents";
import type { V2Page } from "@/lib/api/v2-client";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/**
 * One page of agents (`GET /v2/agents`), newest first: one vault's, or
 * (`vaultId` null) every vault's the person can use. The last page stays on
 * screen, marked stale, while the next search, page or Vault filter loads.
 * `fixed`: the list is one vault's own tab, which keeps only that vault's
 * rows and never shows another vault's.
 */
export const useAgentList = (
  vaultId: string | null,
  q: string,
  cursor: string | null,
  { fixed = false }: { fixed?: boolean } = {},
) => {
  const queryKeys = useQueryKeys();
  return useQuery<V2Page<ConnectedAgent>>({
    queryKey: queryKeys.v2.agents.list(vaultId, q, cursor),
    queryFn: () => list({ vaultId, q, cursor }),
    placeholderData: keepPreviousWithin(
      fixed && vaultId !== null
        ? queryKeys.v2.vaultAgentLists(vaultId)
        : queryKeys.v2.agentLists(),
    ),
    retry: retryUnlessRefused,
  });
};

/**
 * One page of a vault's agents (`GET /v2/agents?vault=`). The last page of
 * the SAME vault stays on screen while the next search or page loads.
 * Another vault's rows never do.
 */
export const useVaultAgents = (
  vaultId: string,
  q: string,
  cursor: string | null,
) => useAgentList(vaultId, q, cursor, { fixed: true });

/** One agent on a vault the person can use (`GET /v2/agents/{id}`). Opened
 *  from an agent list (Agents, or a vault's tab), its row draws the page on
 *  the click. */
export const useConnectedAgent = (id: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useQuery<ConnectedAgent>({
    queryKey: queryKeys.v2.agents.detail(id),
    queryFn: () => get(id),
    placeholderData: () =>
      rowFromCachedLists<ConnectedAgent>(
        queryClient,
        queryKeys.v2.agents.root(),
        id,
      ),
    retry: retryUnlessRefused,
  });
};

/** How often the banner looks for agents the person just connected. */
export const NEW_AGENTS_POLL_MS = 15_000;
/** How long a new agent counts as new. */
export const NEW_AGENT_MS = 24 * 60 * 60 * 1_000;
/** The banner reads this many of the person's newest agents. */
export const NEW_AGENTS_READ = 20;

/**
 * Where the banner's read starts: a day before `now`, or just after the
 * newest agent the person closed it for, whichever is later. An unreadable
 * `closedAt` counts as never closed.
 */
export const newAgentsSince = (
  closedAt: string | null,
  now: number = Date.now(),
): string => {
  const dayAgo = now - NEW_AGENT_MS;
  const closed = closedAt === null ? Number.NaN : Date.parse(closedAt);
  return new Date(
    Number.isNaN(closed) ? dayAgo : Math.max(dayAgo, closed + 1),
  ).toISOString();
};

/**
 * The agents the person connected in the last 24 hours and has not closed
 * the banner for, newest first: what the "agent connected" banner shows.
 * It asks again every 15 s while the tab is in front, so an agent that
 * connects from a terminal shows up by itself. The API keeps only the
 * agents made since the start, so a read that finds none costs little.
 * An agent the read finds while the screen is open reaches the rest of it
 * too: the agent lists, the vaults and the Overview's totals are read again.
 */
export const useNewAgents = (closedAt: string | null) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  const queryKey = queryKeys.v2.newAgents(closedAt);
  return useQuery({
    queryKey,
    queryFn: async () => {
      const page = await listMine({
        since: newAgentsSince(closedAt),
        limit: NEW_AGENTS_READ,
      });
      const before = queryClient.getQueryData<V2Page<ConnectedAgent>>(queryKey);
      if (before && before.data[0]?.id !== page.data[0]?.id) {
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.v2.agentLists(),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.v2.vaults.root(),
          }),
          queryClient.invalidateQueries({ queryKey: queryKeys.v2.counts() }),
        ]);
      }
      return page;
    },
    refetchInterval: NEW_AGENTS_POLL_MS,
    retry: false,
  });
};

/** How often the connect dialog asks whether the agent has connected. */
export const ARRIVAL_POLL_MS = 2_000;
/** When it stops asking. */
export const ARRIVAL_GIVE_UP_MS = 10 * 60 * 1_000;
/** How many of a list's newest pages a first-run check reads each time. */
export const ARRIVAL_SCAN_PAGES = 4;

/**
 * A first-run check that waits for something to exist: `find` runs every
 * 2 s while `enabled`, and stops for good once it answers a row. It reads
 * what is true now, so a reload keeps its progress. Nothing is kept once
 * the page goes.
 */
export const usePollUntilFound = <T>(
  queryKey: QueryKey,
  find: () => Promise<T | null>,
  enabled: boolean,
) =>
  useQuery({
    queryKey,
    queryFn: find,
    enabled: (query) => enabled && !query.state.data,
    refetchInterval: (query) => (query.state.data ? false : ARRIVAL_POLL_MS),
    refetchIntervalInBackground: true,
    gcTime: 0,
    staleTime: 0,
    retry: retryUnlessRefused,
  });

export interface AgentArrival {
  /** The agent that connected after the command was made, once there is one. */
  agent: ConnectedAgent | null;
  /** Ten minutes went by with no new agent: the asking has stopped. */
  timedOut: boolean;
  isError: boolean;
}

/** Whether `agent` was made at or after `since` (both ISO, both the
 *  server's clock). An unreadable time is not an arrival. */
export const connectedSince = (
  agent: Pick<ConnectedAgent, "createdAt">,
  since: string,
): boolean => {
  const at = Date.parse(agent.createdAt);
  const from = Date.parse(since);
  return !Number.isNaN(at) && !Number.isNaN(from) && at >= from;
};

/** Current-state onboarding check: a reload must not lose an existing agent. */
export const useVaultAgentPresence = (vaultId: string, enabled: boolean) => {
  const queryKeys = useQueryKeys();
  return usePollUntilFound(
    queryKeys.v2.agentPresence(vaultId),
    async () => (await list({ vaultId, limit: 1 })).data[0] ?? null,
    enabled,
  );
};

/**
 * Waits for a new agent on a vault: asks for the vault's newest agent every
 * 2 s, and stops when it was made at or after `since`, or after 10 minutes.
 * `since` is a time on the server's clock, so a browser clock that is off
 * cannot hide or invent an arrival. `null`: no wait.
 */
export const useAgentArrival = (
  vaultId: string,
  since: string | null,
): AgentArrival => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  const enabled = since !== null;

  // The wait ends 10 minutes after it began, on a timer, so a tab left
  // open stops asking even when no answer comes back.
  const [endedFor, setEndedFor] = useState<string | null>(null);
  useEffect(() => {
    if (since === null) return;
    const timer = setTimeout(() => setEndedFor(since), ARRIVAL_GIVE_UP_MS);
    return () => clearTimeout(timer);
  }, [since]);
  const ended = enabled && endedFor === since;

  const newest = useQuery({
    queryKey: queryKeys.v2.agentArrival(vaultId, since ?? ""),
    queryFn: async (): Promise<ConnectedAgent | null> => {
      const agent = (await list({ vaultId, limit: 1 })).data[0] ?? null;
      if (!agent || since === null || !connectedSince(agent, since))
        return null;
      // The vault's lists and counts gain a row, and the banner an agent.
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.agentLists(),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.newAgentLists(),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.vaults.root(),
        }),
      ]);
      return agent;
    },
    enabled: enabled && !ended,
    // Every answer is asked fresh: a remembered one would hide the arrival.
    gcTime: 0,
    staleTime: 0,
    retry: retryUnlessRefused,
    // Only while the page is on screen: coming back to it asks at once.
    refetchInterval: (query) => (query.state.data ? false : ARRIVAL_POLL_MS),
  });

  if (!enabled) return { agent: null, timedOut: false, isError: false };
  const agent = newest.data ?? null;
  return {
    agent,
    timedOut: ended && agent === null,
    isError: newest.isError,
  };
};

/** One millisecond after an ISO time: an agent made then or later is new. */
const justAfter = (iso: string): string =>
  new Date(Date.parse(iso) + 1).toISOString();

/** Any time at all: in a vault with no agent, the first one is new. */
const ANY_TIME = new Date(0).toISOString();

export interface NextAgentArrival extends AgentArrival {
  /** Notes where the wait starts, then waits. A second call while it
   *  waits keeps the first start; after an arrival or the timeout it
   *  starts over. */
  start: () => Promise<void>;
  /** Whether a wait was started for this vault. */
  started: boolean;
}

/**
 * Waits for the next agent on a vault when nothing marks the start but the
 * person's own click: Connect an agent makes no token, so `start()` notes
 * the vault's newest agent, by the server's clock, and the wait then looks
 * for one made after it. `null`: no vault yet, no wait.
 */
export const useNextAgentArrival = (
  vaultId: string | null,
): NextAgentArrival => {
  const [mark, setMark] = useState<{ vaultId: string; since: string } | null>(
    null,
  );
  const since =
    vaultId !== null && mark?.vaultId === vaultId ? mark.since : null;
  const arrival = useAgentArrival(vaultId ?? "", since);
  const waiting = since !== null && !arrival.agent && !arrival.timedOut;
  const start = async () => {
    if (vaultId === null || waiting) return;
    try {
      const newest = (await list({ vaultId, limit: 1 })).data[0];
      setMark({
        vaultId,
        since: newest ? justAfter(newest.createdAt) : ANY_TIME,
      });
    } catch {
      // No start to wait from: the prompt was still copied, and the new
      // agent still shows on the vault once it connects.
    }
  };
  return { ...arrival, start, started: since !== null };
};

/** What an agent write makes stale: every agent key, and the vaults,
 *  whose rows count their agents. */
const afterAgentWrite = (queryClient: QueryClient, queryKeys: QueryKeys) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.agents.root() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
  ]);

/**
 * Both writes show their refusals in the dialog that made them, so neither
 * toasts an error.
 */
export const useRenameAgent = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<ConnectedAgent, Error, { id: string; name: string }>({
    mutationFn: ({ id, name }) => rename(id, name),
    onSuccess: async (renamed) => {
      toast.success("Agent renamed");
      queryClient.setQueryData(queryKeys.v2.agents.detail(renamed.id), renamed);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.v2.agents.root(),
      });
    },
  });
};

/**
 * Disconnects an agent. Its credential stops at once: the API flushes the
 * agent's vault from the gateway after the commit. The agent's own page is
 * not asked for again: it is about to be left, and asking would only fetch
 * a 404.
 */
export const useDisconnectAgent = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: disconnect,
    onSuccess: async (_, id) => {
      toast.success("Agent disconnected");
      queryClient.removeQueries({
        queryKey: queryKeys.v2.agents.detail(id),
      });
      await afterAgentWrite(queryClient, queryKeys);
    },
  });
};

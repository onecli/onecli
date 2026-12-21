"use client";

import { useRef } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { keepPreviousWithin } from "@/lib/api/keep-previous";
import type { QueryKeys } from "@/lib/api/keys";
import { rowFromCachedLists } from "@/lib/api/row-from-cached-lists";
import {
  addService,
  change,
  end,
  get,
  list,
  removeService,
  start,
  type AgentSession,
  type AgentSessionEnd,
  type AgentSessionSummary,
  type SessionListState,
  type StartAgentSession,
} from "@/lib/api/v2-agent-sessions";
import type { V2Page } from "@/lib/api/v2-client";
import { retryUnlessRefused } from "@/lib/screens/refusals";
import { listAllDevices } from "@/hooks/use-devices";
import {
  arrivedSession,
  baselineOf,
  type ArrivalMatch,
  type Baseline,
} from "@/lib/screens/sessions/new-session/session-watch";
import { usePollUntilFound } from "./use-poll-until-found";

/**
 * One page of a vault's agent sessions (`GET /v2/agent-sessions?vault=`),
 * newest first: the live ones or the ended ones, of everyone or (with
 * `identityId`) only what one identity started. The last page of the same
 * organization stays on screen, marked stale, while the next state, search
 * or page loads.
 */
export const useVaultSessions = (
  vaultId: string,
  status: SessionListState | null,
  q: string,
  cursor: string | null,
  identityId: string | null = null,
) => {
  const queryKeys = useQueryKeys();
  return useQuery<V2Page<AgentSessionSummary>>({
    queryKey: queryKeys.v2.agentSessions.list(
      vaultId,
      status,
      q,
      cursor,
      identityId,
    ),
    queryFn: () => list({ vaultId, identityId, status, q, cursor }),
    placeholderData: keepPreviousWithin(
      queryKeys.v2.agentSessions.vaultLists(vaultId),
    ),
    retry: retryUnlessRefused,
  });
};

/** How many sessions a service's panel lists before it points to the
 *  vault's own list. */
export const SERVICE_SESSIONS_SHOWN = 10;

/**
 * The live sessions that list one service
 * (`GET /v2/agent-sessions?vault=&service=&status=live`), newest first:
 * one more than the page shows, so it knows whether there are more.
 */
export const useServiceSessions = (vaultId: string, serviceId: string) => {
  const queryKeys = useQueryKeys();
  return useQuery<V2Page<AgentSessionSummary>>({
    queryKey: queryKeys.v2.agentSessions.ofService(vaultId, serviceId),
    queryFn: () =>
      list({
        vaultId,
        serviceId,
        status: "live",
        limit: SERVICE_SESSIONS_SHOWN + 1,
      }),
    retry: retryUnlessRefused,
  });
};

/**
 * One session (`GET /v2/agent-sessions/{id}`). Opened from a list, its row
 * draws the page's header on the click: the row has everything but the
 * services by name, which come with the page's own read.
 */
export const useAgentSession = (id: string, enabled = true) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useQuery<AgentSession>({
    queryKey: queryKeys.v2.agentSessions.detail(id),
    queryFn: () => get(id),
    placeholderData: () => {
      const row = rowFromCachedLists<AgentSessionSummary>(
        queryClient,
        queryKeys.v2.agentSessions.lists(),
        id,
      );
      return row ? { ...row, services: [] } : undefined;
    },
    retry: retryUnlessRefused,
    enabled,
  });
};

/** How many of a vault's newest sessions the wait for a new one reads. */
const ARRIVAL_ROWS = 20;

/** The person's own devices, by id. Null when they cannot be read: then
 *  any device's session counts, as it is only a hint on screen. */
const ownDeviceIds = async (): Promise<ReadonlySet<string> | null> => {
  try {
    return new Set((await listAllDevices()).map((device) => device.id));
  } catch {
    return null;
  }
};

/**
 * The session an agent starts outside the dashboard, once it is there: a
 * vault's newest sessions are read every 2 s while `enabled`, and the
 * first read is the baseline, so only a session made after it matches.
 * A device's session counts only from one of the person's own devices,
 * read once a candidate is there. Null until then.
 */
export const useSessionArrival = (
  vaultId: string,
  match: ArrivalMatch,
  enabled: boolean,
) => {
  const queryKeys = useQueryKeys();
  // Not drawn from: what was there when the wait began.
  const baseline = useRef<Baseline | null>(null);
  return usePollUntilFound(
    queryKeys.v2.agentSessions.arrival(vaultId, match),
    async () => {
      const { data } = await list({ vaultId, limit: ARRIVAL_ROWS });
      if (baseline.current === null) {
        baseline.current = baselineOf(data);
        return null;
      }
      const candidate = arrivedSession(data, baseline.current, match);
      if (candidate === null || match.starter !== "device") return candidate;
      return arrivedSession(
        data,
        baseline.current,
        match,
        await ownDeviceIds(),
      );
    },
    enabled,
  );
};

/**
 * What a session write makes stale: every session read, the vaults (whose
 * rows count their live sessions), the machines and devices (whose rows
 * count theirs too), and usage (it names the sessions it counts, so a
 * renamed one too). The API tells the gateway itself.
 */
const afterSessionWrite = (queryClient: QueryClient, queryKeys: QueryKeys) =>
  Promise.all([
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.agentSessions.root(),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.machines.root(),
    }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.devices.root(),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.usage.root() }),
  ]);

export interface StartSessionInput {
  session: StartAgentSession;
  /**
   * Given the session's token, once, with the session. The token goes to
   * the caller's own state and nowhere else: what this mutation returns,
   * and so what the cache holds, is the session without it. Called as
   * soon as the start answers, before the lists are read again.
   */
  reveal: (token: string, session: AgentSession) => void;
}

/**
 * Starts a session (`POST /v2/agent-sessions`). A refusal is shown by the
 * dialog that asked, so nothing is toasted on error.
 */
export const useStartSession = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      session,
      reveal,
    }: StartSessionInput): Promise<AgentSession> => {
      const { token, ...started } = await start(session);
      reveal(token, started);
      return started;
    },
    // Nothing of a finished call is kept once its dialog is gone.
    gcTime: 0,
    onSuccess: () => afterSessionWrite(queryClient, queryKeys),
  });
};

/** The session a write is about. */
export type SessionRef = Pick<AgentSessionSummary, "id">;

/**
 * The five writes below show their refusals in the dialog or row that made
 * them, so none toasts an error.
 */
export const useRenameSession = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<AgentSession, Error, { id: string; name: string }>({
    mutationFn: ({ id, name }) => change(id, { name }),
    onSuccess: async (renamed) => {
      toast.success("Session renamed");
      queryClient.setQueryData(
        queryKeys.v2.agentSessions.detail(renamed.id),
        renamed,
      );
      // A name decides nothing at the gateway: only the reads go stale.
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.agentSessions.lists(),
        }),
        queryClient.invalidateQueries({ queryKey: queryKeys.v2.usage.root() }),
      ]);
    },
  });
};

/** Moves a live session's end (`PATCH` with one of the three ends). */
export const useChangeSessionEnd = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<AgentSession, Error, { id: string; end: AgentSessionEnd }>(
    {
      mutationFn: ({ id, end: newEnd }) => change(id, newEnd),
      onSuccess: async (changed) => {
        toast.success("Session end changed");
        queryClient.setQueryData(
          queryKeys.v2.agentSessions.detail(changed.id),
          changed,
        );
        await afterSessionWrite(queryClient, queryKeys);
      },
    },
  );
};

/**
 * Ends a session: its token stops at once. A 404 means it was ended or
 * removed elsewhere since it was read: the same reads are stale, so they
 * are asked again too.
 */
export const useEndSession = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, SessionRef>({
    mutationFn: ({ id }) => end(id),
    onSuccess: () => {
      toast.success("Session ended");
    },
    onSettled: () => afterSessionWrite(queryClient, queryKeys),
  });
};

export interface SessionServiceInput {
  session: SessionRef;
  serviceId: string;
}

export interface AddSessionServicesInput {
  session: SessionRef;
  /** Services of the session's vault, or its paired secret managers. */
  serviceIds: readonly string[];
  /** Told as each one lands, so the caller can untick it. */
  onAdded?: (serviceId: string) => void;
}

/**
 * Lets a live session use more of its vault: each id in its own call, one
 * after another, so a refusal names the one it refused and the ones
 * before it stay given. The reads go stale once, when the run ends, not
 * once for each id. Also after a refusal: what landed before it shows.
 */
export const useAddSessionServices = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, AddSessionServicesInput>({
    mutationFn: async ({ session, serviceIds, onAdded }) => {
      for (const serviceId of serviceIds) {
        await addService(session.id, serviceId);
        onAdded?.(serviceId);
      }
    },
    onSettled: () => afterSessionWrite(queryClient, queryKeys),
  });
};

/** Takes a service away from a live session. */
export const useRemoveSessionService = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, SessionServiceInput>({
    mutationFn: ({ session, serviceId }) =>
      removeService(session.id, serviceId),
    onSettled: () => afterSessionWrite(queryClient, queryKeys),
  });
};

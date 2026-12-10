"use client";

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
  status: SessionListState,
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

/** How many sessions the service page lists before it points to the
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
 * The first-run check for a live agent session on a vault: the newest one,
 * asked for every 2 s until there is one. It reads what is true now, so a
 * reload keeps its progress.
 */
export const useFirstLiveSession = (vaultId: string, enabled: boolean) => {
  const queryKeys = useQueryKeys();
  return usePollUntilFound(
    queryKeys.v2.agentSessions.firstLive(vaultId),
    async () =>
      (await list({ vaultId, status: "live", limit: 1 })).data[0] ?? null,
    enabled,
  );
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

/**
 * What a session write makes stale: every session read, the vaults (whose
 * rows count their live sessions), the identities (whose rows count theirs
 * too), what sessions asked for (an ended
 * session's requests expire with it), and usage (its filter lists the
 * sessions by name, a new one too). The API tells the gateway itself.
 */
const afterSessionWrite = (queryClient: QueryClient, queryKeys: QueryKeys) =>
  Promise.all([
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.agentSessions.root(),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.vaults.root() }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.identities.root(),
    }),
    queryClient.invalidateQueries({
      queryKey: queryKeys.v2.accessRequests.root(),
    }),
    queryClient.invalidateQueries({ queryKey: queryKeys.v2.usage.root() }),
  ]);

export interface StartSessionInput {
  session: StartAgentSession;
  /**
   * Given the session's token, once. It goes to the caller's own state and
   * nowhere else: what this mutation returns, and so what the cache holds,
   * is the session without it.
   */
  reveal: (token: string) => void;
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
      reveal(token);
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
  /** Services of the session's vault, or its paired password managers. */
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

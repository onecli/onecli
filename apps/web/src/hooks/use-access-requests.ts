"use client";

import { counts } from "@/lib/api/v2-counts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { keepPreviousWithin } from "@/lib/api/keep-previous";
import {
  answer,
  list,
  type AccessRequest,
  type AnswerAccess,
} from "@/lib/api/v2-access-requests";
import type { V2Page } from "@/lib/api/v2-client";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/** How often a screen that shows what waits looks again. */
export const WAITING_ACCESS_REFETCH_MS = 5_000;
/** How often the bell does. Polite: not while the tab is hidden. */
export const BELL_ACCESS_REFETCH_MS = 30_000;

/**
 * What agent sessions asked for and nobody answered yet, on one vault or
 * (null) on every vault the person can use. Always `status=pending`: with
 * no status the API lists answered requests too. The bell and the
 * Overview read the same entry per vault. A session's page asks the API
 * for that session's alone. Every entry is under the access requests'
 * key, so an answer in one moves the others at once.
 */
/**
 * How many access requests wait on the person, over every vault they can
 * use: the bell's badge. The API's own count (`GET /v2/counts`), so it is
 * right past a page of the list. Under the access requests' key, so an
 * answer anywhere moves it.
 */
export const useWaitingAccessRequestCount = (enabled = true) => {
  const queryKeys = useQueryKeys();
  return useQuery<number>({
    queryKey: queryKeys.v2.accessRequests.waitingCount(),
    queryFn: async () => (await counts()).accessRequests,
    refetchInterval: BELL_ACCESS_REFETCH_MS,
    refetchIntervalInBackground: false,
    retry: retryUnlessRefused,
    enabled,
  });
};

export const useWaitingAccessRequests = (
  vaultId: string | null,
  {
    enabled = true,
    every = WAITING_ACCESS_REFETCH_MS,
    sessionId,
  }: {
    enabled?: boolean;
    every?: number;
    /** Only what this session of the vault asked for. */
    sessionId?: string;
  } = {},
) => {
  const queryKeys = useQueryKeys();
  return useQuery<V2Page<AccessRequest>>({
    queryKey:
      vaultId !== null && sessionId
        ? queryKeys.v2.accessRequests.waitingOfSession(vaultId, sessionId)
        : queryKeys.v2.accessRequests.waiting(vaultId),
    queryFn: () => list({ vaultId, sessionId, status: "pending" }),
    refetchInterval: every,
    refetchIntervalInBackground: false,
    retry: retryUnlessRefused,
    enabled,
  });
};

/**
 * Everything one session asked for, newest first, answered or not, one
 * page at a time. The last page of the same session stays on screen while
 * the next loads.
 */
export const useSessionAccessRequests = (
  sessionId: string,
  cursor: string | null,
) => {
  const queryKeys = useQueryKeys();
  return useQuery<V2Page<AccessRequest>>({
    queryKey: queryKeys.v2.accessRequests.ofSession(sessionId, cursor),
    queryFn: () => list({ sessionId, cursor }),
    placeholderData: keepPreviousWithin(
      queryKeys.v2.accessRequests.sessionPages(sessionId),
    ),
    retry: retryUnlessRefused,
  });
};

export interface AnswerAccessInput {
  request: Pick<AccessRequest, "id">;
  answer: AnswerAccess;
}

/**
 * Allow or deny one request. The card that asked shows a refusal in
 * place, so nothing is toasted. Whatever the answer (a 409 means someone
 * answered first), what waits is read again everywhere. Allowing changes
 * what the session may use, so the session reads follow. The API tells
 * the gateway itself.
 */
export const useAnswerAccessRequest = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<AccessRequest, Error, AnswerAccessInput>({
    mutationFn: ({ request, answer: body }) => answer(request.id, body),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.accessRequests.root(),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.agentSessions.root(),
        }),
      ]),
  });
};

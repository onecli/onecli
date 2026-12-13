"use client";

import {
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import {
  approve,
  deny,
  services,
  sources,
  vaults,
  verify,
  type ApproveAgentSessionRequest,
} from "@/lib/api/v2-agent-session-requests";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/**
 * The hooks of the `/start-session` screen. Refusals are shown on the
 * screen itself, next to the field they are about, so none of these raises
 * a toast.
 */

/** The vaults the person can use in one organization. */
export const useRequestVaults = (organizationId: string | undefined) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.startSession.vaults(organizationId ?? ""),
    // No organization, no read: the client refuses an empty one.
    queryFn: organizationId ? () => vaults(organizationId) : skipToken,
    retry: retryUnlessRefused,
  });
};

/** One vault's services in that organization, to tick from. */
export const useRequestVaultServices = (
  organizationId: string,
  vaultId: string | undefined,
) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.startSession.services(organizationId, vaultId ?? ""),
    queryFn:
      organizationId && vaultId
        ? () => services(vaultId, organizationId)
        : skipToken,
    retry: retryUnlessRefused,
  });
};

/** One vault's paired password managers in that organization, to tick
 *  from. */
export const useRequestVaultSources = (
  organizationId: string,
  vaultId: string | undefined,
) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.startSession.sources(organizationId, vaultId ?? ""),
    queryFn: () => sources(vaultId ?? "", organizationId),
    retry: retryUnlessRefused,
    enabled: vaultId !== undefined,
  });
};

export interface VerifyRequestInput {
  userCode: string;
  organizationId: string;
}

/** Looks a typed code up. A wrong code is counted by the API. */
export const useVerifySessionRequest = () =>
  useMutation({
    mutationFn: ({ userCode, organizationId }: VerifyRequestInput) =>
      verify(userCode, organizationId),
  });

export interface ApproveRequestInput extends VerifyRequestInput {
  id: string;
  /** The session the approval starts: its vault, services, name and end. */
  session: ApproveAgentSessionRequest;
}

/** Starts the session the agent asked for, on the vault and with the
 *  services the person chose. */
export const useApproveSessionRequest = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      userCode,
      session,
      organizationId,
    }: ApproveRequestInput) => approve(id, userCode, session, organizationId),
    // The session shows in the vault's list from now on. The page's address
    // names no organization: the one the person picked goes stale.
    onSuccess: (_started, { organizationId }) =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.v2.root(organizationId),
      }),
  });
};

export interface DenyRequestInput extends VerifyRequestInput {
  id: string;
}

export const useDenySessionRequest = () =>
  useMutation({
    mutationFn: ({ id, userCode, organizationId }: DenyRequestInput) =>
      deny(id, userCode, organizationId),
  });

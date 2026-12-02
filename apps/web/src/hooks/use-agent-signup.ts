"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import {
  approve,
  deny,
  personalVault,
  vaults,
  verify,
} from "@/lib/api/v2-agent-signups";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/**
 * The hooks of the `/connect-agent` screen. Refusals are shown on the
 * screen itself, next to the field they are about, so none of these raises
 * a toast.
 */

/** The vaults the person can use in one organization. */
export const useSignupVaults = (organizationId: string | undefined) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.connectAgent.vaults(organizationId ?? ""),
    queryFn: () => vaults(organizationId ?? ""),
    retry: retryUnlessRefused,
    enabled: organizationId !== undefined,
  });
};

/**
 * The person's personal vault in one organization, the one a sign-up
 * picks for them. `null` when they have none there.
 */
export const useSignupPersonalVault = (organizationId: string | undefined) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.v2.connectAgent.personalVault(organizationId ?? ""),
    queryFn: () => personalVault(organizationId ?? ""),
    retry: retryUnlessRefused,
    enabled: organizationId !== undefined,
  });
};

export interface VerifySignupInput {
  userCode: string;
  organizationId: string;
}

/** Looks a typed code up. A wrong code is counted by the API. */
export const useVerifySignup = () =>
  useMutation({
    mutationFn: ({ userCode, organizationId }: VerifySignupInput) =>
      verify(userCode, organizationId),
  });

export interface ApproveSignupInput extends VerifySignupInput {
  id: string;
  vaultId: string;
}

export const useApproveSignup = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      userCode,
      vaultId,
      organizationId,
    }: ApproveSignupInput) => approve(id, userCode, vaultId, organizationId),
    // The agent appears in the vault's list once it has collected.
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["v2"], exact: false }),
  });
};

export interface DenySignupInput extends VerifySignupInput {
  id: string;
}

export const useDenySignup = () =>
  useMutation({
    mutationFn: ({ id, userCode, organizationId }: DenySignupInput) =>
      deny(id, userCode, organizationId),
  });

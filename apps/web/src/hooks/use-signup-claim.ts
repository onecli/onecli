"use client";

import {
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import {
  claim,
  lookUp,
  verify,
  type ClaimChoice,
  type ClaimProof,
} from "@/lib/api/v2-signups";
import { retryUnlessRefused } from "@/lib/screens/refusals";

/**
 * The hooks of the `/claim` page. Refusals are shown on the page itself,
 * so none of these raises a toast. The link's token and the typed code
 * are held by the page alone: neither is in a query key, and a mutation
 * that was given one is forgotten with its call (`gcTime: 0`).
 */

/**
 * The sign-up the link names, read once the page has drawn and before any
 * sign-in. The API counts each read as the link being opened, so it is
 * asked once: never again on focus, and not kept after the page.
 */
export const useSignupLookup = (claimToken: string | null) => {
  const queryKeys = useQueryKeys();
  return useQuery({
    queryKey: queryKeys.signupClaim(),
    queryFn: claimToken ? () => lookUp(claimToken) : skipToken,
    retry: retryUnlessRefused,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
};

/** Looks a typed code up, for a signed-in person who came by the mailed
 *  link. A wrong code is counted by the API. */
export const useVerifySignup = () =>
  useMutation({ mutationFn: (code: string) => verify(code), gcTime: 0 });

export interface ClaimSignupInput {
  id: string;
  proof: ClaimProof;
  choice: ClaimChoice;
  organizationId: string;
}

/**
 * Approves the agent into the organization the person picked, as one of
 * their devices or a machine of a vault, and the vault now lists what the
 * agent asked for.
 */
export const useClaimSignup = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, proof, choice, organizationId }: ClaimSignupInput) =>
      claim(id, proof, choice, organizationId),
    gcTime: 0,
    // The page's address names no organization: the one the person picked
    // goes stale, and so does their own list of devices on `/account`.
    onSuccess: (_claimed, { organizationId }) =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.root(organizationId),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.v2.devices.root(),
        }),
      ]),
  });
};

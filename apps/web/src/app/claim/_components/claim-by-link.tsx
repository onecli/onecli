"use client";

import { useEffect } from "react";
import { useSignupLookup } from "@/hooks/use-signup-claim";
import { isNotFound, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { forgetClaimLink } from "@/lib/signup-claim/claim-link";
import { ClaimClaimed } from "./claim-claimed";
import { ClaimDeadEnd } from "./claim-dead-end";
import { ClaimDecide } from "./claim-decide";
import { ClaimSkeleton } from "./claim-skeleton";

export interface ClaimByLinkProps {
  /** The token of the link the agent handed over. */
  claimToken: string;
  signedIn: boolean;
}

/**
 * The page behind the agent's own link. The sign-up is looked up by the
 * link's token before any sign-in. A token that names no live sign-up is a
 * dead end (404). A sign-up that was claimed says by whom. Either way the
 * token has no more use, and is forgotten.
 */
export const ClaimByLink = ({ claimToken, signedIn }: ClaimByLinkProps) => {
  const lookup = useSignupLookup(claimToken);
  const dead = isNotFound(lookup.error);
  const over = dead || lookup.data?.status === "claimed";
  useEffect(() => {
    if (over) forgetClaimLink();
  }, [over]);

  if (dead) return <ClaimDeadEnd />;
  if (lookup.isPending) return <ClaimSkeleton />;
  if (lookup.isError)
    return (
      <ScreenError
        title="Could not load this link"
        requestId={requestIdOf(lookup.error)}
        onRetry={() => void lookup.refetch()}
        retrying={lookup.isFetching}
      />
    );
  if (lookup.data.status === "claimed")
    return <ClaimClaimed signup={lookup.data} />;
  return (
    <ClaimDecide
      signup={lookup.data}
      proof={{ claimToken }}
      signedIn={signedIn}
    />
  );
};

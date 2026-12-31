"use client";

import { useClaimLink } from "@/lib/signup-claim/use-claim-link";
import { useAuth } from "@/providers/auth-provider";
import { ClaimByLink } from "./claim-by-link";
import { ClaimByMail } from "./claim-by-mail";
import { ClaimDeadEnd } from "./claim-dead-end";
import { ClaimSkeleton } from "./claim-skeleton";

/**
 * `/claim`: an agent with no account signed up by itself and handed its
 * person a link. Here the person sees what is asked, signs in or signs up
 * the normal way, and approves the agent into their own organization: as
 * one of their devices, or as a machine of a vault.
 *
 * Two links lead here. The agent's own carries a token as its fragment
 * (`/claim#oc_claim_…`): the page reads it in the browser, takes it off
 * the address, and sends it only in the body of the API calls. The mailed
 * one is `/claim` alone: the person signs in, then types the code their
 * agent shows (`ClaimByMail`).
 *
 * Opening the page changes nothing. Only Approve, pressed by a signed-in
 * person, claims.
 */
export const ClaimPage = () => {
  const link = useClaimLink();
  const { isAuthenticated, isLoading } = useAuth();

  if (link === null) return <ClaimSkeleton />;
  if (link.kind === "broken") return <ClaimDeadEnd />;
  if (link.kind === "none") return <ClaimByMail />;
  if (isLoading) return <ClaimSkeleton />;
  return (
    <ClaimByLink claimToken={link.claimToken} signedIn={isAuthenticated} />
  );
};

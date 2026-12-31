"use client";

import { useAuth } from "@/providers/auth-provider";
import { ClaimByCode } from "./claim-by-code";
import { ClaimCard } from "./claim-card";
import { ClaimSignIn } from "./claim-sign-in";
import { ClaimSkeleton } from "./claim-skeleton";
import { SIGN_IN_FOR_CODE } from "./claim-words";

/**
 * The page behind the mailed link, `/claim` alone: sign in, then type the
 * code the agent shows.
 */
export const ClaimByMail = () => {
  const { isAuthenticated, isLoading } = useAuth();

  if (isLoading) return <ClaimSkeleton />;
  if (isAuthenticated) return <ClaimByCode />;
  return (
    <ClaimCard>
      <ClaimSignIn note={SIGN_IN_FOR_CODE} />
    </ClaimCard>
  );
};

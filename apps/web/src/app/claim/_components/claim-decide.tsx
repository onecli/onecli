"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type {
  ClaimProof,
  ClaimedSignup,
  SignupClaim,
} from "@/lib/api/v2-signups";
import { vaultPath } from "@/lib/navigation";
import { forgetClaimLink } from "@/lib/signup-claim/claim-link";
import { ClaimAsked } from "./claim-asked";
import { ClaimCard } from "./claim-card";
import { ClaimConfirm } from "./claim-confirm";
import { ClaimDone } from "./claim-done";
import { ClaimSignIn } from "./claim-sign-in";

export interface ClaimDecideProps {
  signup: SignupClaim;
  proof: ClaimProof;
  signedIn: boolean;
}

/**
 * A live sign-up, on one card. Signed out: what is asked, and the way to
 * sign in and come back. Signed in: the same, with the choices and
 * Approve. Once approved, the link's token is forgotten and the browser
 * goes on to the vault's Services, where what the agent asked for waits.
 */
export const ClaimDecide = ({ signup, proof, signedIn }: ClaimDecideProps) => {
  const router = useRouter();
  const [claimed, setClaimed] = useState<ClaimedSignup | null>(null);

  if (claimed) return <ClaimDone claimed={claimed} />;
  return (
    <ClaimCard>
      {signedIn ? (
        <ClaimConfirm
          signup={signup}
          proof={proof}
          onClaimed={(next) => {
            forgetClaimLink();
            setClaimed(next);
            router.replace(
              vaultPath(next.organizationId, next.vaultId, "services"),
            );
          }}
        />
      ) : (
        <>
          <ClaimAsked signup={signup} />
          <ClaimSignIn />
        </>
      )}
    </ClaimCard>
  );
};

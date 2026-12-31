"use client";

import { useState } from "react";
import type { SignupClaim } from "@/lib/api/v2-signups";
import { ClaimCard } from "./claim-card";
import { ClaimCodeForm } from "./claim-code-form";
import { ClaimDecide } from "./claim-decide";
import { ClaimSignedInAs } from "./claim-signed-in-as";

/**
 * The page behind the mailed link, for a signed-in person: the code their
 * agent shows, then the same card as the agent's own link opens. The code
 * they typed is what proves the claim.
 */
export const ClaimByCode = () => {
  const [found, setFound] = useState<{
    signup: SignupClaim;
    code: string;
  } | null>(null);

  if (found)
    return (
      <ClaimDecide
        signup={found.signup}
        proof={{ code: found.code }}
        signedIn
      />
    );
  return (
    <>
      <ClaimCard>
        <ClaimCodeForm onFound={(signup, code) => setFound({ signup, code })} />
      </ClaimCard>
      <ClaimSignedInAs />
    </>
  );
};

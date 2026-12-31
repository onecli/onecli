import Link from "next/link";
import { CheckCheck } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import type { SignupClaim } from "@/lib/api/v2-signups";
import { PageNotice } from "@/lib/components/page-notice";
import { claimedLine } from "./claim-words";

export interface ClaimClaimedProps {
  signup: Pick<SignupClaim, "claimedBy" | "claimedAt">;
}

/**
 * A link that was used: it claims once. The page says who approved the
 * agent (masked, as the API sends it) and when, so a person who did not
 * can tell their agent.
 */
export const ClaimClaimed = ({ signup }: ClaimClaimedProps) => (
  <PageNotice
    icon={CheckCheck}
    title="This agent is already approved"
    words={
      <>
        <span translate="no">{claimedLine(signup)}</span> The link works once.
        If that was not you, tell your agent: it can sign up again.
      </>
    }
  >
    <Button asChild variant="outline" className="mt-1 max-sm:h-11">
      <Link href="/">Open OneCLI</Link>
    </Button>
  </PageNotice>
);

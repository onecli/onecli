import Link from "next/link";
import { Check } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import type { ClaimedSignup } from "@/lib/api/v2-signups";
import { PageNotice } from "@/lib/components/page-notice";
import { vaultPath } from "@/lib/navigation";
import { claimedAsLine, managesLine } from "./claim-words";

export interface ClaimDoneProps {
  claimed: ClaimedSignup;
}

/**
 * The page once the person approved: a mark, what the agent is now (a
 * device of theirs, or a machine of the vault, by its name), and the way
 * on. The browser is already going to the vault's Services, where what the
 * agent asked for waits: the link is for when that move does not land. No
 * key is ever on this page: the agent keeps its own, or swaps it by itself
 * when the person chose the other kind.
 */
export const ClaimDone = ({ claimed }: ClaimDoneProps) => (
  <PageNotice
    icon={Check}
    tone="done"
    title="Agent approved"
    words={
      <>
        <span className="text-foreground font-medium" translate="no">
          {claimed.identity.name}
        </span>{" "}
        {claimedAsLine(claimed.identity.kind)}
        {claimed.identity.kind === "device"
          ? ` ${managesLine(claimed.manages)} You can sign it out on your Account page.`
          : null}
      </>
    }
  >
    <Button asChild variant="outline" className="mt-1 max-sm:h-11">
      <Link
        href={vaultPath(claimed.organizationId, claimed.vaultId, "services")}
      >
        Go to the vault&rsquo;s services
      </Link>
    </Button>
  </PageNotice>
);

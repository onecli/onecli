"use client";

import type { useDecideV2Approval } from "@/hooks/use-v2-approvals";
import { useVault } from "@/hooks/use-vaults";
import type { V2Approval } from "@/lib/api/v2-approvals";
import { WaitingRequestRow } from "@/lib/screens/activity/waiting-request-row";

export interface ScreensWaitingApprovalProps {
  approval: V2Approval;
  decide: ReturnType<typeof useDecideV2Approval>;
}

/**
 * One held call in the bell's list. The bell lists every vault's, and a
 * session's name is its own only within a vault, so the row says which
 * vault: read from a list already cached when one holds it, else by its
 * id.
 */
export const ScreensWaitingApproval = ({
  approval,
  decide,
}: ScreensWaitingApprovalProps) => {
  const vault = useVault(approval.vaultId);
  return (
    <WaitingRequestRow
      approval={approval}
      decide={decide}
      layout="compact"
      vaultName={vault.data?.name}
    />
  );
};

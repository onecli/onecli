"use client";

import { useVault } from "@/hooks/use-vaults";
import {
  WaitingRequestRow,
  type WaitingRequestRowProps,
} from "@/lib/screens/activity/waiting-request-row";

export type ScreensWaitingApprovalProps = Pick<
  WaitingRequestRowProps,
  "approval" | "over" | "decide"
>;

/**
 * One held call in the bell's list. The bell lists every vault's, so the
 * row says which vault: read from a list already cached when one holds
 * it, else by its id.
 */
export const ScreensWaitingApproval = ({
  approval,
  over,
  decide,
}: ScreensWaitingApprovalProps) => {
  const vault = useVault(approval.vaultId);
  return (
    <WaitingRequestRow
      approval={approval}
      over={over}
      decide={decide}
      layout="compact"
      vaultName={vault.data?.name}
    />
  );
};

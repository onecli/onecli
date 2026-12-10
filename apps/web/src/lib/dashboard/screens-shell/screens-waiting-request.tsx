"use client";

import type { useAnswerAccessRequest } from "@/hooks/use-access-requests";
import { useApps } from "@/hooks/use-apps";
import { useVault } from "@/hooks/use-vaults";
import type { AccessRequest } from "@/lib/api/v2-access-requests";
import { AccessRequestCard } from "@/lib/screens/sessions/access-request-card";

export interface ScreensWaitingRequestProps {
  orgId: string;
  request: AccessRequest;
  answer: ReturnType<typeof useAnswerAccessRequest>;
}

/**
 * One access request in the bell's list. The bell lists every vault's
 * requests, so the card says which vault, and names it in the Add service
 * dialog. The vault is read here: from a list already cached when one
 * holds it, else by its id, whichever page of the vaults it is on. An app the vault lacks is named by that vault's catalogue.
 */
export const ScreensWaitingRequest = ({
  orgId,
  request,
  answer,
}: ScreensWaitingRequestProps) => {
  const vault = useVault(request.vaultId);
  const lacking = request.kind === "service" && request.service === null;
  const apps = useApps({ enabled: lacking, vaultId: request.vaultId });
  return (
    <AccessRequestCard
      orgId={orgId}
      request={request}
      vaultName={vault.data?.name ?? ""}
      nameVault
      apps={apps.data}
      answer={answer}
    />
  );
};

"use client";

import { useState } from "react";
import { useMe } from "@/hooks/use-me";
import { useVaultPick } from "@/hooks/use-vault-pick";
import { firstVaultPick } from "./vault-pick";

/**
 * A pick of one vault across the person's organizations, on a page whose
 * URL names none (a connect link's pick, the page that approves a chat
 * app). The organization starts on the one the sign-in names, and the
 * vault on the oldest one the person made on the first page: a later page
 * adds choices, never a new start. A pick that is no longer listed (the
 * organization changed) falls back to the start.
 */
export const useVaultChoice = () => {
  const me = useMe();
  const organizations = me.data?.organizations ?? [];
  const [pickedOrganization, setPickedOrganization] = useState<string | null>(
    null,
  );
  const [pickedVault, setPickedVault] = useState<string | null>(null);
  const organizationId =
    pickedOrganization ??
    me.data?.activeOrganizationId ??
    organizations[0]?.id ??
    undefined;
  const vaults = useVaultPick(organizationId);
  const listed = vaults.data?.vaults ?? [];
  return {
    me,
    organizations,
    /** Undefined: the person is in no organization, or is not read yet. */
    organizationId,
    chooseOrganization: (id: string) => {
      setPickedOrganization(id);
      setPickedVault(null);
    },
    vaults,
    /** Every vault read so far in the organization. */
    listed,
    /** Empty: no vault there, or none read yet. */
    vaultId:
      pickedVault !== null && listed.some((vault) => vault.id === pickedVault)
        ? pickedVault
        : firstVaultPick(vaults.data?.firstPageVaults ?? []),
    chooseVault: setPickedVault,
  };
};

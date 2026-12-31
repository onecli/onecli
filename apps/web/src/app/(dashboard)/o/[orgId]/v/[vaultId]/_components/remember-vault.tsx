"use client";

import { useEffect } from "react";
import { forgetStored, useLocalStorage } from "@/hooks/use-local-storage";
import { useVault } from "@/hooks/use-vaults";
import { lastVaultKey } from "@/lib/last-vault";
import { isNotYours } from "@/lib/screens/refusals";

export interface RememberVaultProps {
  orgId: string;
  vaultId: string;
}

/**
 * Remembers the vault on screen as the one the person last opened in this
 * organization, in this browser. Draws nothing.
 *
 * Only a vault the API answers for is remembered, and one it refuses (403
 * or 404: deleted, or not this person's) is forgotten, so the sidebar
 * never links to a page that is Not found. It writes once for the vault
 * it is given, not each time the memory changes: a vault deleted from its
 * own page stays forgotten while the page closes.
 */
export const RememberVault = ({ orgId, vaultId }: RememberVaultProps) => {
  const [, store] = useLocalStorage(lastVaultKey(orgId));
  const vault = useVault(vaultId);
  const answers = vault.isSuccess && !vault.isPlaceholderData;
  const refused = isNotYours(vault.error);
  useEffect(() => {
    if (answers) store(vaultId);
  }, [answers, store, vaultId]);
  useEffect(() => {
    if (refused) forgetStored(lastVaultKey(orgId), vaultId);
  }, [refused, orgId, vaultId]);
  return null;
};

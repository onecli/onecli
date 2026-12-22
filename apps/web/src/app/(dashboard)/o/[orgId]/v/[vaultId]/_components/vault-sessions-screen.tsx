"use client";

import { useSearchParams } from "next/navigation";
import { sessionPlaceFrom } from "@/lib/screens/sessions/session-words";
import { useSessionListPage } from "@/lib/screens/sessions/use-session-list-page";
import { VaultGate } from "./vault-gate";
import { VaultSessionsSkeleton } from "./vault-sessions-skeleton";
import { VaultSessions } from "./vault-sessions";

export interface VaultSessionsScreenProps {
  orgId: string;
  vaultId: string;
}

/**
 * A vault's Agent sessions: the live ones, or the ones that are over, with
 * New agent session beside the search and in the empty list. Its half, its
 * search and its page are in the URL (`?status=`, `?q=`, `?cursor=`).
 *
 * The list's page needs only the address, so it is read beside the vault
 * and not after it. The list reads the same key, so it is asked for once.
 */
export const VaultSessionsScreen = ({
  orgId,
  vaultId,
}: VaultSessionsScreenProps) => {
  useSessionListPage(vaultId, sessionPlaceFrom(useSearchParams()));
  return (
    <VaultGate vaultId={vaultId} skeleton={<VaultSessionsSkeleton />}>
      {(vault) => <VaultSessions orgId={orgId} vault={vault} />}
    </VaultGate>
  );
};

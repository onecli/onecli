"use client";

import type { Vault } from "@/lib/api/v2-vaults";
import {
  sharedNameIds,
  vaultSecondLine,
} from "@/lib/screens/vaults/shared-names";
import { NewVaultCard } from "./new-vault-card";
import { VaultCard } from "./vault-card";
import { VAULTS_GRID_CLASS } from "./vault-grid-classes";
import { VaultsGridSkeleton } from "./vaults-grid-skeleton";

export interface VaultsGridProps {
  orgId: string;
  /** The page's vaults. `undefined` while the first answer is on its way. */
  vaults: Vault[] | undefined;
  /** The vaults are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** The dashed New vault card closes the list: on its last page only. */
  showNewCard: boolean;
  now?: number;
  onNewVault: () => void;
  onRename: (vault: Vault, opener: HTMLElement | null) => void;
  onDelete: (vault: Vault, opener: HTMLElement | null) => void;
}

/** The vaults as cards. The same page and the same paging as the list. */
export const VaultsGrid = ({
  orgId,
  vaults,
  stale = false,
  showNewCard,
  now,
  onNewVault,
  onRename,
  onDelete,
}: VaultsGridProps) => {
  if (vaults === undefined)
    return (
      <div aria-busy="true">
        <span className="sr-only">Loading vaults</span>
        <VaultsGridSkeleton />
      </div>
    );
  const shared = sharedNameIds(vaults);
  return (
    <ul className={VAULTS_GRID_CLASS} aria-label="Vaults" aria-busy={stale}>
      {vaults.map((vault) => (
        <VaultCard
          key={vault.id}
          orgId={orgId}
          vault={vault}
          secondLine={vaultSecondLine(vault, shared)}
          now={now}
          onRename={onRename}
          onDelete={onDelete}
        />
      ))}
      {showNewCard ? <NewVaultCard onClick={onNewVault} /> : null}
    </ul>
  );
};

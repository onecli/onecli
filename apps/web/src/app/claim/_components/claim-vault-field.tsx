"use client";

import { Skeleton } from "@onecli/ui/components/skeleton";
import type { useVaultPick } from "@/hooks/use-vault-pick";
import { VAULT_PICK_LIMIT } from "@/lib/api/v2-vault-pick";
import { refusalText } from "@/lib/api/v2-client";
import type { Vault } from "@/lib/api/v2-vaults";
import { PickField } from "@/lib/components/pick-field";
import { NEW_VAULT } from "./claim-vaults";

export interface ClaimVaultFieldProps {
  vaults: ReturnType<typeof useVaultPick>;
  /** The vaults on offer: for a machine, only those the person manages. */
  offered: readonly Vault[];
  /** The vault picked, or `NEW_VAULT`. */
  value: string;
  onChange: (pick: string) => void;
  /** "New vault for Muse": always offered, last. */
  newLabel: string;
  disabled: boolean;
}

/** The vault the agent works in: the person's vaults on offer, and a new
 *  one named after the agent. */
export const ClaimVaultField = ({
  vaults,
  offered,
  value,
  onChange,
  newLabel,
  disabled,
}: ClaimVaultFieldProps) => {
  if (vaults.isPending)
    return (
      // A field row's shape: its word and its value.
      <div aria-busy="true" className="flex items-center justify-between gap-4">
        <span className="sr-only">Loading your vaults</span>
        <Skeleton className="h-4 w-12" />
        <Skeleton className="h-9 w-56" />
      </div>
    );
  if (vaults.isError)
    return (
      <p role="alert" className="text-sm text-destructive">
        {refusalText(vaults.error)}
      </p>
    );
  return (
    <>
      <PickField
        label="Vault"
        choices={[
          ...offered.map((vault) => ({ id: vault.id, label: vault.name })),
          { id: NEW_VAULT, label: newLabel },
        ]}
        value={value}
        onChange={onChange}
        disabled={disabled}
      />
      {vaults.data.nextCursor !== null ? (
        <p className="-mt-3 text-xs text-muted-foreground">
          Showing your first {VAULT_PICK_LIMIT} vaults.
        </p>
      ) : null}
    </>
  );
};

"use client";

import type { useVaultPick } from "@/hooks/use-vault-pick";
import { refusalText } from "@/lib/api/v2-client";
import type { Vault } from "@/lib/api/v2-vaults";
import { FieldRowSkeleton } from "@/lib/components/field-row-skeleton";
import { PickField, type PickFieldProps } from "@/lib/components/pick-field";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";

export interface VaultPickFieldProps {
  vaults: ReturnType<typeof useVaultPick>;
  /** The vaults on offer: all the person can use, or fewer. */
  offered: readonly Vault[];
  /** The vault picked, or `create`'s id. */
  value: string;
  onChange: (pick: string) => void;
  /** A new vault ("New vault for Muse"): offered last, drawn as the making
   *  of one rather than as a vault of that name. */
  create?: PickFieldProps["create"];
  disabled?: boolean;
}

/**
 * The vault of a pick on a page whose URL names no organization (the
 * claim page, the page that approves a chat app): the person's vaults on
 * offer, each with its tile as the vault switcher draws them. With none
 * on offer and no new one to make, it says so.
 */
export const VaultPickField = ({
  vaults,
  offered,
  value,
  onChange,
  create,
  disabled,
}: VaultPickFieldProps) => {
  if (vaults.isPending) return <FieldRowSkeleton label="Loading your vaults" />;
  if (vaults.isError)
    return (
      <p role="alert" className="text-sm text-destructive">
        {refusalText(vaults.error)}
      </p>
    );
  if (offered.length === 0 && create === undefined)
    return (
      <p className="text-sm text-muted-foreground">
        You have no vault here yet.
      </p>
    );
  return (
    <PickField
      label="Vault"
      choices={offered.map((vault) => ({
        id: vault.id,
        label: vault.name,
        icon: (
          <VaultTile
            name={vault.name}
            logoUrl={vault.logoUrl}
            color={vault.color}
            size="sm"
          />
        ),
      }))}
      create={create}
      value={value}
      onChange={onChange}
      disabled={disabled}
    />
  );
};

"use client";

import Link from "next/link";
import { useVaultIntent } from "@/hooks/use-vault-intent";
import type { Vault } from "@/lib/api/v2-vaults";
import { vaultPath } from "@/lib/navigation";
import { VaultRowMenu } from "@/lib/screens/vaults/vault-row-menu";
import { VaultMembers } from "@/lib/screens/vaults/vault-members";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import { vaultCounts, vaultUsedWords } from "@/lib/screens/vaults/vault-words";

export interface VaultCardProps {
  orgId: string;
  vault: Vault;
  /** The slug, when another vault on the page shares this one's name. */
  secondLine?: string | null;
  /** The time "Used N ago" is measured from. Now, unless a test pins it. */
  now?: number;
  onRename: (vault: Vault, opener: HTMLElement | null) => void;
  onDelete: (vault: Vault, opener: HTMLElement | null) => void;
}

/**
 * One vault in the grid: its tile, name, counts, then a footer with its
 * people on the left and when it was last used plus its menu on the right.
 * The whole card opens the vault (a stretched link), and the menu sits above
 * that link so it stays its own button. A pointer resting on it starts the
 * vault's reads, so it opens with its rows.
 */
export const VaultCard = ({
  orgId,
  vault,
  secondLine = null,
  now,
  onRename,
  onDelete,
}: VaultCardProps) => {
  const intent = useVaultIntent();
  return (
    <li className="bg-card focus-within:ring-ring hover:border-border-strong relative flex flex-col rounded-lg border p-4 transition-colors focus-within:ring-2">
      <VaultTile
        name={vault.name}
        logoUrl={vault.logoUrl}
        color={vault.color}
        size="lg"
      />
      <div className="mt-4 min-w-0">
        <h2 className="truncate text-base font-semibold" title={vault.name}>
          <Link
            href={vaultPath(orgId, vault.id)}
            className="outline-none after:absolute after:inset-0 after:rounded-lg"
            {...intent(vault.id)}
          >
            {vault.name}
          </Link>
        </h2>
        {secondLine !== null ? (
          <p className="text-muted-foreground truncate font-mono text-xs">
            {secondLine}
          </p>
        ) : null}
        <p className="text-muted-foreground mt-0.5 text-sm">
          {vaultCounts(vault)}
        </p>
      </div>
      <div className="border-border-soft mt-4 flex min-h-11 items-center justify-between gap-3 border-t pt-3">
        <div className="min-w-0 shrink">
          <VaultMembers members={vault.members} count={vault.memberCount} />
        </div>
        <div className="flex min-w-0 shrink-0 items-center gap-1">
          <span className="text-muted-foreground truncate text-sm">
            {vault.lastUsedAt === null ? (
              vaultUsedWords(null)
            ) : (
              <time dateTime={vault.lastUsedAt}>
                {vaultUsedWords(vault.lastUsedAt, now)}
              </time>
            )}
          </span>
          <div className="relative z-10 -my-1 -mr-1.5">
            <VaultRowMenu
              name={vault.name}
              // Only who manages the vault is offered these. With neither,
              // there is no menu.
              {...(vault.canManage && {
                onRename: (opener: HTMLElement | null) =>
                  onRename(vault, opener),
                onDelete: (opener: HTMLElement | null) =>
                  onDelete(vault, opener),
              })}
            />
          </div>
        </div>
      </div>
    </li>
  );
};

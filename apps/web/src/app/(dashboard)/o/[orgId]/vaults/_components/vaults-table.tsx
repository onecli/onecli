"use client";

import Link from "next/link";
import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@onecli/ui/components/table";
import { cn } from "@onecli/ui/lib/utils";
import { useVaultIntent } from "@/hooks/use-vault-intent";
import type { Vault } from "@/lib/api/v2-vaults";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { vaultPath } from "@/lib/navigation";
import { VaultRowMenu } from "@/lib/screens/vaults/vault-row-menu";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import {
  sharedNameIds,
  vaultSecondLine,
} from "@/lib/screens/vaults/shared-names";

export interface VaultsTableProps {
  orgId: string;
  /** The page's rows. `undefined` while the first answer is on its way. */
  vaults: Vault[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** `opener` is the row's menu button, to give the keyboard back to. */
  onRename: (vault: Vault, opener: HTMLElement | null) => void;
  onDelete: (vault: Vault, opener: HTMLElement | null) => void;
}

const DAY = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

const created = (iso: string): string => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "" : DAY.format(at);
};

const SKELETON_ROWS = [0, 1, 2, 3];

/**
 * The vaults list. Its columns are what `GET /v2/vaults` returns: a name,
 * two counts and the day it was made. On a narrow screen the day and the
 * agent count give way, and the name, the service count and the menu stay.
 */
export const VaultsTable = ({
  orgId,
  vaults,
  stale = false,
  onRename,
  onDelete,
}: VaultsTableProps) => {
  const shared = sharedNameIds(vaults ?? []);
  const intent = useVaultIntent();
  return (
    // No dimming while a new answer loads: faded text would drop under AA.
    // `aria-busy` says it, and the pager holds its links until the rows land.
    <div
      className="bg-card overflow-hidden rounded-lg border"
      aria-busy={vaults === undefined || stale}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Vault</TableHead>
            <TableHead className="w-24">Services</TableHead>
            <TableHead className="hidden w-28 sm:table-cell">
              Active sessions
            </TableHead>
            <TableHead className="hidden w-40 md:table-cell">Created</TableHead>
            <TableHead className="w-12">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {vaults === undefined
            ? SKELETON_ROWS.map((row) => (
                // A row's shape, so the first answer fills it in place.
                <TableRow key={row} aria-hidden="true">
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <Skeleton className="hidden size-8 shrink-0 rounded-none sm:block" />
                      <Skeleton className="h-4 w-36 max-w-full" />
                    </div>
                  </TableCell>
                  <TableCell>
                    <Skeleton className="h-4 w-6" />
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">
                    <Skeleton className="h-4 w-6" />
                  </TableCell>
                  <TableCell className="hidden md:table-cell">
                    <Skeleton className="h-4 w-24" />
                  </TableCell>
                  <TableCell className="py-1 text-right">
                    {/* The row menu's own size (`icon-sm`), so the
                        columns do not shift when the rows arrive. */}
                    <Skeleton className="ml-auto size-7" />
                  </TableCell>
                </TableRow>
              ))
            : vaults.map((vault) => {
                const second = vaultSecondLine(vault, shared);
                return (
                  <TableRow key={vault.id}>
                    <TableCell className="max-w-0 whitespace-normal">
                      <div className="flex min-w-0 items-center gap-3">
                        {/* Gives way on a phone, as an agent's tile. */}
                        <VaultTile
                          name={vault.name}
                          logoUrl={vault.logoUrl}
                          color={vault.color}
                          size="row"
                          className="hidden sm:flex"
                        />
                        <div className="min-w-0">
                          <Link
                            href={vaultPath(orgId, vault.id)}
                            className={cn(
                              TEXT_LINK_CLASS,
                              "block truncate text-sm font-medium",
                            )}
                            title={vault.name}
                            {...intent(vault.id)}
                          >
                            {vault.name}
                          </Link>
                          {second !== null ? (
                            <span className="text-muted-foreground block truncate font-mono text-xs">
                              {second}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className="tabular-nums">
                      {vault.serviceCount}
                    </TableCell>
                    <TableCell className="hidden tabular-nums sm:table-cell">
                      {vault.sessionCount}
                    </TableCell>
                    <TableCell className="text-muted-foreground hidden md:table-cell">
                      <time dateTime={vault.createdAt}>
                        {created(vault.createdAt)}
                      </time>
                    </TableCell>
                    <TableCell className="py-1 text-right">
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
                    </TableCell>
                  </TableRow>
                );
              })}
        </TableBody>
      </Table>
      {vaults === undefined ? (
        <span className="sr-only">Loading vaults</span>
      ) : null}
    </div>
  );
};

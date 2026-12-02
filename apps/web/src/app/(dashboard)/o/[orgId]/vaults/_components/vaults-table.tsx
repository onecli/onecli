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
import { useVaultIntent } from "@/hooks/use-vault-intent";
import type { Vault } from "@/lib/api/v2-vaults";
import { vaultPath } from "@/lib/navigation";
import { VaultRowMenu } from "@/lib/screens/vaults/vault-row-menu";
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
 * agent count give way, and the name, the item count and the menu stay.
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
            <TableHead className="w-20 text-right">Items</TableHead>
            <TableHead className="hidden w-20 text-right sm:table-cell">
              Agents
            </TableHead>
            <TableHead className="hidden w-36 md:table-cell">Created</TableHead>
            <TableHead className="w-12">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {vaults === undefined
            ? SKELETON_ROWS.map((row) => (
                <TableRow key={row}>
                  <TableCell colSpan={5}>
                    <Skeleton className="h-5 w-full" />
                  </TableCell>
                </TableRow>
              ))
            : vaults.map((vault) => {
                const second = vaultSecondLine(vault, shared);
                return (
                  <TableRow key={vault.id}>
                    <TableCell className="max-w-0 whitespace-normal">
                      <Link
                        href={vaultPath(orgId, vault.id)}
                        className="focus-visible:ring-ring block truncate rounded-sm text-sm font-medium outline-none hover:underline focus-visible:ring-2"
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
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {vault.itemCount}
                    </TableCell>
                    <TableCell className="hidden text-right tabular-nums sm:table-cell">
                      {vault.agentCount}
                    </TableCell>
                    <TableCell className="text-muted-foreground hidden md:table-cell">
                      <time dateTime={vault.createdAt}>
                        {created(vault.createdAt)}
                      </time>
                    </TableCell>
                    <TableCell className="py-1 text-right">
                      <VaultRowMenu
                        name={vault.name}
                        onRename={
                          vault.personal
                            ? undefined
                            : (opener) => onRename(vault, opener)
                        }
                        onDelete={
                          vault.personal
                            ? undefined
                            : (opener) => onDelete(vault, opener)
                        }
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

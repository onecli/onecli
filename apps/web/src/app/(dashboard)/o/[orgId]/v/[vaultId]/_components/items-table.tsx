"use client";

import { useMemo, useRef, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@onecli/ui/components/table";
import { useApps } from "@/hooks/use-apps";
import type { Item } from "@/lib/api/v2-items";
import { itemPath } from "@/lib/navigation";
import { ItemName } from "@/lib/screens/items/item-name";
import { sortedItems, unusedFlag } from "@/lib/screens/items/item-words";
import { ManagePermissionsSheet } from "@/lib/screens/items/manage-permissions-sheet";
import { WorksOnChip } from "@/lib/screens/items/works-on-chip";

export interface ItemsTableProps {
  orgId: string;
  /** The page's rows. `undefined` while the first answer is on its way. */
  items: Item[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** The vault's name, for the permissions sheet. Null while not known. */
  vaultName?: string | null;
  /** The time the unused flag is measured from. Now, unless a test pins it. */
  now?: Date;
}

const SKELETON_ROWS = [0, 1, 2, 3];

/**
 * A vault's items. Its columns are what `GET /v2/vaults/{id}/items`
 * returns, in kind order: apps, then LLM keys, then API keys, each by
 * name. On a narrow screen the service gives way, and the name and
 * Manage stay. An app's row shows the app's mark and name, read from
 * the catalogue: the item carries only the app's id.
 */
export const ItemsTable = ({
  orgId,
  items,
  stale = false,
  vaultName = null,
  now = new Date(),
}: ItemsTableProps) => {
  const hasApp = items?.some((item) => item.kind === "app") ?? false;
  const apps = useApps({ enabled: hasApp });
  const [managed, setManaged] = useState<Item | null>(null);
  // The Manage button that opened the sheet: the keyboard goes back to it.
  const opener = useRef<HTMLElement | null>(null);
  const manage = (item: Item, from: HTMLElement) => {
    opener.current = from;
    setManaged(item);
  };
  const returnFocus = (event: Event) => {
    if (!opener.current?.isConnected) return;
    event.preventDefault();
    opener.current.focus();
  };
  const rows = useMemo(() => (items ? sortedItems(items) : undefined), [items]);

  return (
    // No dimming while a new answer loads: faded text would drop under AA.
    <div
      className="bg-card w-full max-w-[60rem] overflow-hidden rounded-lg border"
      aria-busy={rows === undefined || stale}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-[46%]">Item</TableHead>
            <TableHead className="hidden md:table-cell">Service</TableHead>
            <TableHead className="w-32 text-right sm:w-36">
              Permissions
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows === undefined
            ? SKELETON_ROWS.map((row) => (
                // A real row's shape: tile, name over its subtitle, the
                // service chip, Manage.
                <TableRow key={row} aria-hidden="true">
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <Skeleton className="hidden size-8 shrink-0 rounded-md sm:block" />
                      <div className="flex flex-col gap-1.5">
                        <Skeleton className="h-4 w-36" />
                        <Skeleton className="h-3 w-16" />
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="hidden md:table-cell">
                    <Skeleton className="h-5 w-32 rounded-none" />
                  </TableCell>
                  <TableCell className="text-right">
                    <Skeleton className="ml-auto h-8 w-24" />
                  </TableCell>
                </TableRow>
              ))
            : rows.map((item) => (
                <TableRow key={item.id}>
                  <TableCell className="max-w-0 whitespace-normal">
                    <ItemName
                      item={item}
                      apps={apps.data}
                      href={itemPath(orgId, item.id)}
                    >
                      {unusedFlag(item, now) ? (
                        <Badge variant="outline">{unusedFlag(item, now)}</Badge>
                      ) : null}
                    </ItemName>
                  </TableCell>
                  <TableCell className="hidden max-w-0 md:table-cell">
                    <WorksOnChip hosts={item.hosts} />
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-muted-foreground hover:text-foreground"
                      aria-label={`Manage permissions of ${item.name}`}
                      onClick={(event) => manage(item, event.currentTarget)}
                    >
                      <SlidersHorizontal aria-hidden="true" />
                      Manage
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
        </TableBody>
      </Table>
      {rows === undefined ? (
        <span className="sr-only">Loading items</span>
      ) : null}
      <ManagePermissionsSheet
        item={managed}
        vaultName={vaultName}
        onClose={() => setManaged(null)}
        onCloseAutoFocus={returnFocus}
      />
    </div>
  );
};

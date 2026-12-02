"use client";

import { useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@onecli/ui/components/empty";
import { useVaultItems } from "@/hooks/use-items";
import { V2ApiError } from "@/lib/api/v2-client";
import { ITEMS_PAGE_SIZE } from "@/lib/api/v2-items";
import { vaultPath } from "@/lib/navigation";
import { ListPager } from "@/lib/screens/list-pager";
import {
  FIRST_PAGE_TRAIL,
  pagePlace,
  pageRange,
  trailAfterNext,
  type PageTrail,
} from "@/lib/screens/page-trail";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ItemsTable } from "./items-table";

export interface VaultItemsProps {
  orgId: string;
  vaultId: string;
  /** The vault's name, for the permissions sheet. */
  vaultName?: string | null;
  /** `?cursor=`: the page of the list, or null for the first. */
  cursor: string | null;
  /** Opens Add item, from the button that was pressed. */
  onAddItem: (from: HTMLElement) => void;
}

/**
 * The Items tab of a vault: the apps and keys in it, newest first, a page
 * at a time. The page is in the URL, so a reload and a shared link show
 * the same rows.
 */
export const VaultItems = ({
  orgId,
  vaultId,
  vaultName = null,
  cursor,
  onAddItem,
}: VaultItemsProps) => {
  const items = useVaultItems(vaultId, cursor);

  // The cursors walked through in this visit, per vault.
  const [walked, setWalked] = useState<{ vaultId: string; trail: PageTrail }>({
    vaultId,
    trail: FIRST_PAGE_TRAIL,
  });
  const trail = walked.vaultId === vaultId ? walked.trail : FIRST_PAGE_TRAIL;
  const place = pagePlace(trail, cursor);

  const firstHref = vaultPath(orgId, vaultId);
  const rows = items.data?.data;
  const nextCursor = items.data?.nextCursor ?? null;
  // A cursor the API no longer takes (400) is a dead link, not a failure.
  const deadLink =
    cursor !== null &&
    items.error instanceof V2ApiError &&
    items.error.status === 400;

  if (items.isError && !deadLink)
    return (
      <ScreenError
        title="Could not load this vault's items"
        requestId={requestIdOf(items.error)}
        onRetry={() => void items.refetch()}
        retrying={items.isFetching}
      />
    );

  if (deadLink || (rows?.length === 0 && cursor !== null))
    return (
      <Empty className="bg-card rounded-lg border">
        <EmptyHeader>
          <EmptyTitle>Nothing on this page</EmptyTitle>
          <EmptyDescription>
            This link points to a page of the list that is no longer there.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button asChild variant="outline">
            <Link href={firstHref}>Go to the first page</Link>
          </Button>
        </EmptyContent>
      </Empty>
    );

  if (rows?.length === 0)
    return (
      <Empty className="bg-card rounded-lg border">
        <EmptyHeader>
          <EmptyTitle>No items yet</EmptyTitle>
          <EmptyDescription>
            Add a connected app, an API key or an LLM key. Agents on this vault
            can use it at once.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            variant="brand"
            onClick={(event) => onAddItem(event.currentTarget)}
          >
            <Plus aria-hidden="true" />
            Add item
          </Button>
        </EmptyContent>
      </Empty>
    );

  return (
    <div className="flex flex-col gap-4">
      <ItemsTable
        orgId={orgId}
        items={rows}
        stale={items.isPlaceholderData}
        vaultName={vaultName}
      />
      {rows && (cursor !== null || nextCursor !== null) ? (
        <ListPager
          noun="items"
          range={pageRange(place.page, ITEMS_PAGE_SIZE, rows.length)}
          loading={items.isPlaceholderData}
          previousHref={
            place.previous === undefined
              ? null
              : vaultPath(orgId, vaultId, "items", { cursor: place.previous })
          }
          firstHref={place.page === null ? firstHref : null}
          nextHref={
            nextCursor && !items.isPlaceholderData
              ? vaultPath(orgId, vaultId, "items", { cursor: nextCursor })
              : null
          }
          onNext={() => {
            if (nextCursor)
              setWalked({
                vaultId,
                trail: trailAfterNext(trail, cursor, nextCursor),
              });
          }}
        />
      ) : null}
    </div>
  );
};

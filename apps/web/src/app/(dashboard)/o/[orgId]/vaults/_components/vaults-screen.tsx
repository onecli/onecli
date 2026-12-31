"use client";

import { useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { PageHeader } from "@dashboard/page-header";
import { useDebouncedSearch } from "@/hooks/use-debounced-search";
import { useVaults } from "@/hooks/use-vaults";
import { V2ApiError } from "@/lib/api/v2-client";
import { failedToShow, isDeadCursor } from "@/lib/screens/refusals";
import { VAULTS_PAGE_SIZE, type Vault } from "@/lib/api/v2-vaults";
import { vaultPath, vaultsPath } from "@/lib/navigation";
import { ListPager } from "@/lib/screens/list-pager";
import {
  FIRST_PAGE_TRAIL,
  pagePlace,
  pageRange,
  trailAfterNext,
  type PageTrail,
} from "@/lib/screens/page-trail";
import { ScreenError } from "@/lib/screens/screen-error";
import { DeleteVaultDialog } from "@/lib/screens/vaults/delete-vault-dialog";
import { NewVaultDialog } from "@/lib/screens/vaults/new-vault-dialog";
import { RenameVaultDialog } from "@/lib/screens/vaults/rename-vault-dialog";
import { replaceUrl } from "@/lib/shallow-url";
import { VaultsEmpty } from "./vaults-empty";
import { VaultsGrid } from "./vaults-grid";
import { VAULT_SEARCH_MAX, VaultsSearch } from "./vaults-search";
import { VaultsTable } from "./vaults-table";
import { VaultsViewToggle, vaultViewFrom } from "./vaults-view-toggle";

export interface VaultsScreenProps {
  orgId: string;
}

/** `?q=` as the API takes it: trimmed, and never longer than it allows. */
const searchFrom = (raw: string | null): string =>
  (raw ?? "").trim().slice(0, VAULT_SEARCH_MAX);

/**
 * The vaults of one organization: search, pages, and the three writes.
 * The URL holds the search and the page (`?q=`, `?cursor=`), so a reload,
 * a shared link and the back button all show the same rows.
 */
export const VaultsScreen = ({ orgId }: VaultsScreenProps) => {
  const router = useRouter();
  const params = useSearchParams();
  const q = searchFrom(params.get("q"));
  const cursor = params.get("cursor") || null;
  // Grid or list. In the URL, so a reload and a shared link keep it.
  const view = vaultViewFrom(params.get("view"));

  // A new search starts at its first page. `replace`: one history entry for
  // the search, not one per letter.
  const [typed, search] = useDebouncedSearch({
    committed: q,
    normalize: searchFrom,
    commit: (next) => replaceUrl(vaultsPath(orgId, { q: next, view })),
  });

  // The cursors walked through in this visit, per search.
  const [walked, setWalked] = useState<{ q: string; trail: PageTrail }>({
    q,
    trail: FIRST_PAGE_TRAIL,
  });
  const trail = walked.q === q ? walked.trail : FIRST_PAGE_TRAIL;
  const place = pagePlace(trail, cursor);

  const vaults = useVaults(q, cursor);
  const [newOpen, setNewOpen] = useState(false);
  const [renaming, setRenaming] = useState<Vault | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleting, setDeleting] = useState<Vault | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  // Rename and Delete open from a row's menu. When they close, the
  // keyboard goes back to that row's menu button, or to "New vault" when
  // the row is gone (it was deleted, or the list moved on).
  const opener = useRef<HTMLElement | null>(null);
  const newVaultButton = useRef<HTMLButtonElement>(null);
  const returnFocus = (event: Event) => {
    event.preventDefault();
    const row = opener.current;
    (row?.isConnected ? row : newVaultButton.current)?.focus();
  };

  const firstHref = vaultsPath(orgId, { q, view });
  const rows = vaults.data?.data;
  const nextCursor = vaults.data?.nextCursor ?? null;
  // A cursor the API no longer takes (400) is a dead link, not a failure.
  const deadLink = isDeadCursor(cursor, vaults.error);
  const emptyKind =
    deadLink || (rows?.length === 0 && cursor !== null)
      ? "gone-page"
      : rows?.length === 0
        ? q
          ? "no-match"
          : "none"
        : null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Vaults"
        action={
          <Button ref={newVaultButton} onClick={() => setNewOpen(true)}>
            <Plus aria-hidden="true" />
            New vault
          </Button>
        }
      />
      <div className="flex items-center justify-between gap-3">
        <VaultsSearch value={typed} onChange={search} />
        <VaultsViewToggle
          value={view}
          // The same page in the other view: the cursor stays.
          onChange={(next) =>
            replaceUrl(vaultsPath(orgId, { q, cursor, view: next }))
          }
        />
      </div>

      {failedToShow(vaults) && !deadLink ? (
        <ScreenError
          title="Could not load your vaults"
          requestId={
            vaults.error instanceof V2ApiError ? vaults.error.requestId : null
          }
          onRetry={() => void vaults.refetch()}
          retrying={vaults.isFetching}
        />
      ) : emptyKind ? (
        <VaultsEmpty
          kind={emptyKind}
          q={q}
          firstHref={firstHref}
          onClearSearch={() => search("")}
          onNewVault={() => setNewOpen(true)}
        />
      ) : (
        <>
          {view === "grid" ? (
            <VaultsGrid
              orgId={orgId}
              vaults={rows}
              stale={vaults.isPlaceholderData}
              showNewCard={rows !== undefined && nextCursor === null}
              onNewVault={() => setNewOpen(true)}
              onRename={(vault, from) => {
                opener.current = from;
                setRenaming(vault);
                setRenameOpen(true);
              }}
              onDelete={(vault, from) => {
                opener.current = from;
                setDeleting(vault);
                setDeleteOpen(true);
              }}
            />
          ) : (
            <VaultsTable
              orgId={orgId}
              vaults={rows}
              stale={vaults.isPlaceholderData}
              onRename={(vault, from) => {
                opener.current = from;
                setRenaming(vault);
                setRenameOpen(true);
              }}
              onDelete={(vault, from) => {
                opener.current = from;
                setDeleting(vault);
                setDeleteOpen(true);
              }}
            />
          )}
          {rows && (cursor !== null || nextCursor !== null) ? (
            <ListPager
              noun="vaults"
              range={pageRange(place.page, VAULTS_PAGE_SIZE, rows.length)}
              loading={vaults.isPlaceholderData}
              previousHref={
                place.previous === undefined
                  ? null
                  : vaultsPath(orgId, { q, cursor: place.previous, view })
              }
              firstHref={place.page === null ? firstHref : null}
              nextHref={
                nextCursor && !vaults.isPlaceholderData
                  ? vaultsPath(orgId, { q, cursor: nextCursor, view })
                  : null
              }
              onNext={() => {
                if (nextCursor)
                  setWalked({
                    q,
                    trail: trailAfterNext(trail, cursor, nextCursor),
                  });
              }}
            />
          ) : null}
        </>
      )}

      <NewVaultDialog
        open={newOpen}
        onOpenChange={setNewOpen}
        onCreated={(vault) => router.push(vaultPath(orgId, vault.id))}
      />
      <RenameVaultDialog
        vault={renaming}
        open={renameOpen}
        onOpenChange={setRenameOpen}
        onCloseAutoFocus={returnFocus}
      />
      <DeleteVaultDialog
        vault={deleting}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onCloseAutoFocus={returnFocus}
        onDeleted={() => undefined}
      />
    </div>
  );
};

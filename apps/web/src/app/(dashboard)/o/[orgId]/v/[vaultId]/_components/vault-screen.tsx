"use client";

import { useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Tabs, TabsContent, TabsTrigger } from "@onecli/ui/components/tabs";
import { SlidingTabsList } from "@/lib/components/sliding-tabs-list";
import { useOrgApps } from "@/hooks/use-org-apps";
import { useVault } from "@/hooks/use-vaults";
import {
  VAULT_TABS,
  vaultPath,
  vaultsPath,
  vaultTabFrom,
  type VaultTab,
} from "@/lib/navigation";
import { pushUrl } from "@/lib/shallow-url";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { AddItemDialog } from "@/lib/screens/add-item/add-item-dialog";
import { ownAppLink } from "@/lib/screens/add-item/own-app-links";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ScreenTrail } from "@/lib/screens/screen-trail";
import { SourcesSheet } from "@/lib/screens/sources/sources-sheet";
import { DeleteVaultDialog } from "@/lib/screens/vaults/delete-vault-dialog";
import { RenameVaultDialog } from "@/lib/screens/vaults/rename-vault-dialog";
import { VaultRowMenu } from "@/lib/screens/vaults/vault-row-menu";
import { EditableVaultTile } from "@/lib/screens/vaults/editable-vault-tile";
import { useVaultImage } from "@/lib/screens/vaults/use-vault-image";
import { ActivityLog } from "@/lib/screens/activity/activity-log";
import { agentSearchFrom } from "@/lib/screens/agents/agent-list";
import { VaultPeople } from "@private/vault-people";
import { VaultSharedItems } from "@private/vault-shared-items";
import { VaultAgents } from "./vault-agents";
import { VaultItems } from "./vault-items";
import { DeletedItemsDialog } from "./deleted-items-dialog";
import { VaultScreenSkeleton } from "./vault-screen-skeleton";
import { VAULT_TAB_WORDS } from "./vault-tab-words";

export interface VaultScreenProps {
  orgId: string;
  vaultId: string;
}

/**
 * One vault: its name, its menu, and its tabs. The tab and the page of its
 * list are in the URL (`?tab=`, `?cursor=`), moved with a shallow history
 * entry, so a tab opens on the click and Back returns to the one before. A
 * vault the API will not answer for (not there, or not the person's) is
 * "Not found", whichever.
 */
export const VaultScreen = ({ orgId, vaultId }: VaultScreenProps) => {
  const router = useRouter();
  const params = useSearchParams();
  const tab = vaultTabFrom(params.get("tab"));
  const cursor = params.get("cursor") || null;
  const vault = useVault(vaultId);
  // The head's tile and its menu change the same image.
  const image = useVaultImage(vaultId);

  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [deletedOpen, setDeletedOpen] = useState(false);
  // Read once Add item is open, for its answer alone: a person the API
  // refuses gets no list, and so no link to an app's OAuth app settings.
  const ownApps = useOrgApps({ enabled: addOpen });
  // Rename, Delete and Add item open from a button. When they close, the
  // keyboard goes back to it.
  const opener = useRef<HTMLElement | null>(null);
  const addItem = (from: HTMLElement) => {
    opener.current = from;
    setAddOpen(true);
  };
  const returnFocus = (event: Event) => {
    if (!opener.current?.isConnected) return;
    event.preventDefault();
    opener.current.focus();
  };

  if (vault.isPending) return <VaultScreenSkeleton />;
  if (vault.isError)
    return isNotYours(vault.error) ? (
      <ScreenNotFound />
    ) : (
      <ScreenError
        title="Could not load this vault"
        requestId={requestIdOf(vault.error)}
        onRetry={() => void vault.refetch()}
        retrying={vault.isFetching}
      />
    );

  const { name, itemCount, agentCount, personal, logoUrl } = vault.data;
  // The count beside a tab, from the vault's own answer, as the mock has
  // it. The other tabs have none to show.
  const tabCount: Partial<Record<VaultTab, number>> = {
    items: itemCount,
    agents: agentCount,
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <ScreenTrail
          steps={[
            { label: "Vaults", href: vaultsPath(orgId) },
            { label: name },
          ]}
        />
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex min-w-0 items-center gap-3">
              <EditableVaultTile
                name={name}
                personal={personal}
                logoUrl={logoUrl}
                image={image}
              />
              <h1 className="min-w-0 text-xl font-semibold tracking-tight break-words">
                {name}
              </h1>
            </div>
            {personal ? (
              <p className="text-muted-foreground text-sm">
                Only you and your agents can use this vault.
              </p>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <VaultRowMenu
              name={name}
              onRecentlyDeleted={(from) => {
                opener.current = from;
                setDeletedOpen(true);
              }}
              // A personal vault keeps its name and is never deleted by hand.
              onRename={
                personal
                  ? undefined
                  : (from) => {
                      opener.current = from;
                      setRenameOpen(true);
                    }
              }
              onDelete={
                personal
                  ? undefined
                  : (from) => {
                      opener.current = from;
                      setDeleteOpen(true);
                    }
              }
              // Its person dresses a personal vault too.
              onChangeImage={image.choose}
              onRemoveImage={logoUrl ? image.remove : undefined}
              onSources={(from) => {
                opener.current = from;
                setSourcesOpen(true);
              }}
            />
            <Button
              variant="brand"
              onClick={(event) => addItem(event.currentTarget)}
            >
              <Plus aria-hidden="true" />
              Add item
            </Button>
          </div>
        </div>
      </div>

      <Tabs
        value={tab}
        // A tab is a page of its own: the list's page does not carry over.
        onValueChange={(next) =>
          pushUrl(vaultPath(orgId, vaultId, vaultTabFrom(next)))
        }
        className="gap-4"
      >
        {/* An underlined bar whose green marker slides between tabs. Four
            tabs pass a phone's width: the bar scrolls in its own box. */}
        <SlidingTabsList active={tab} aria-label={`Sections of ${name}`}>
          {VAULT_TABS.map((value) => (
            <TabsTrigger key={value} value={value}>
              {VAULT_TAB_WORDS[value]}
              {tabCount[value] !== undefined ? (
                <span
                  // The tab's name stays its word: the list under it says
                  // how many.
                  aria-hidden="true"
                  className="text-muted-foreground tabular-nums"
                >
                  {tabCount[value]}
                </span>
              ) : null}
            </TabsTrigger>
          ))}
        </SlidingTabsList>
        <TabsContent value="items" className="panel-enter flex flex-col gap-6">
          <VaultItems
            orgId={orgId}
            vaultId={vaultId}
            vaultName={name}
            cursor={cursor}
            onAddItem={addItem}
          />
          <VaultSharedItems vault={{ id: vaultId, name }} />
        </TabsContent>
        <TabsContent value="agents" className="panel-enter">
          <VaultAgents
            orgId={orgId}
            vault={{ id: vaultId, name, personal, logoUrl }}
            q={agentSearchFrom(params.get("q"))}
            cursor={cursor}
          />
        </TabsContent>
        <TabsContent value="people" className="panel-enter">
          <VaultPeople vaultId={vaultId} personal={personal} />
        </TabsContent>
        <TabsContent value="activity" className="panel-enter">
          <ActivityLog orgId={orgId} fixedVault={vaultId} waiting />
        </TabsContent>
      </Tabs>

      <AddItemDialog
        vault={{ id: vaultId, name, personal, logoUrl }}
        open={addOpen}
        onOpenChange={setAddOpen}
        onCloseAutoFocus={returnFocus}
        ownAppLink={(appId) => ownAppLink(orgId, ownApps.data, appId)}
      />
      <DeletedItemsDialog
        vault={{ id: vaultId, name }}
        open={deletedOpen}
        onOpenChange={setDeletedOpen}
        onCloseAutoFocus={returnFocus}
      />
      <SourcesSheet
        vault={{ id: vaultId, name }}
        open={sourcesOpen}
        onOpenChange={setSourcesOpen}
        onCloseAutoFocus={returnFocus}
      />
      <RenameVaultDialog
        vault={vault.data}
        open={renameOpen}
        onOpenChange={setRenameOpen}
        onCloseAutoFocus={returnFocus}
      />
      <DeleteVaultDialog
        vault={vault.data}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onCloseAutoFocus={returnFocus}
        // The page is about a vault that is gone: back to the list.
        onDeleted={() => router.replace(vaultsPath(orgId))}
      />
    </div>
  );
};

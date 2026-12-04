"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { SlidersHorizontal } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import { appById, useApps } from "@/hooks/use-apps";
import { useDeleteItem, useItem, useReplaceItemValue } from "@/hooks/use-items";
import { useVault } from "@/hooks/use-vaults";
import { vaultPath } from "@/lib/navigation";
import { LLM_PROVIDERS } from "@/lib/screens/add-item/add-item-words";
import { openConnectPopup } from "@/lib/connect-popup";
import { DeleteItemDialog } from "@/lib/screens/items/delete-item-dialog";
import { ItemMenu } from "@/lib/screens/items/item-menu";
import { ItemPlainHttp } from "@/lib/screens/items/item-plain-http";
import { ItemTags } from "@/lib/screens/items/item-tags";
import { ItemTile } from "@/lib/screens/items/item-tile";
import { deleteItemWarning } from "@/lib/screens/items/item-words";
import { ManagePermissionsSheet } from "@/lib/screens/items/manage-permissions-sheet";
import { MoveItemDialog } from "@/lib/screens/items/move-item-dialog";
import { ReconnectAppDialog } from "@/lib/screens/items/reconnect-app-dialog";
import { RenameItemDialog } from "@/lib/screens/items/rename-item-dialog";
import { ReplaceValueDialog } from "@/lib/screens/items/replace-value-dialog";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ScreenTrail } from "@/lib/screens/screen-trail";
import { ItemAgents } from "./item-agents";
import { ItemFacts } from "./item-facts";
import { ItemScreenSkeleton } from "./item-screen-skeleton";

export interface ItemScreenProps {
  orgId: string;
  itemId: string;
}

/** A dialog has closed: put the keyboard back on the button that opened it.
 *  After a delete that button is leaving with the page, and is left alone. */
const giveFocusBack = (event: Event, button: HTMLElement | null) => {
  if (!button?.isConnected) return;
  event.preventDefault();
  button.focus();
};

/** A reconnect: the window the press on Reconnect opened, which opening
 *  this is (the dialog starts over for each), and whether it is still up. */
interface Reconnect {
  window: Window | null;
  nth: number;
  open: boolean;
}

/**
 * One item: what it is, and what agents may do with it. An item the API
 * will not answer for (deleted, moved out of reach, or not the person's)
 * is "Not found", whichever.
 */
export const ItemScreen = ({ orgId, itemId }: ItemScreenProps) => {
  const router = useRouter();
  const item = useItem(itemId);
  // The vault's name and agent count. The page works without them.
  const vault = useVault(item.data?.vaultId ?? "", {
    enabled: item.data !== undefined,
  });
  // The app's name, and whether it is a database: an item carries only
  // the app's id. The page works without them.
  const apps = useApps({ enabled: item.data?.kind === "app" });
  const replaceValue = useReplaceItemValue();
  const deleteItem = useDeleteItem();
  const [manageOpen, setManageOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [reconnect, setReconnect] = useState<Reconnect | null>(null);
  const manageButton = useRef<HTMLButtonElement | null>(null);
  const replaceButton = useRef<HTMLButtonElement | null>(null);
  // The menu's button, kept while the dialog it opened is up: the menu item
  // pressed is gone by the time the dialog closes.
  const menuButton = useRef<HTMLElement | null>(null);
  const fromMenu = (open: () => void) => (opener: HTMLElement | null) => {
    menuButton.current = opener;
    open();
  };

  if (item.isPending) return <ItemScreenSkeleton />;
  if (item.isError)
    return isNotYours(item.error) ? (
      <ScreenNotFound />
    ) : (
      <ScreenError
        title="Could not load this item"
        requestId={requestIdOf(item.error)}
        onRetry={() => void item.refetch()}
        retrying={item.isFetching}
      />
    );

  const it = item.data;
  const vaultName = vault.data?.name ?? null;
  const vaultHref = vaultPath(orgId, it.vaultId);
  const app = it.kind === "app" ? appById(apps.data, it.service) : null;
  const serviceName =
    app?.name ??
    LLM_PROVIDERS.find((provider) => provider.id === it.service)?.name ??
    null;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        {/* Two steps, as the mock: the vault, then the item. */}
        <ScreenTrail
          steps={[
            { label: vaultName ?? "Vault", href: vaultHref },
            { label: it.name },
          ]}
        />
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <ItemTile item={it} app={app} />
            <h1 className="min-w-0 text-xl font-semibold tracking-tight break-words">
              {it.name}
            </h1>
            <ItemTags item={it} />
            {app?.database ? <Badge variant="outline">Database</Badge> : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <ItemMenu
              onRename={fromMenu(() => setRenameOpen(true))}
              // An app cannot be moved: it is connected again in the other
              // vault. So an app has no Move, and only an app has Reconnect.
              {...(it.kind === "app"
                ? {
                    onReconnect: fromMenu(() =>
                      // Opened in this press, so the browser lets it through.
                      setReconnect((last) => ({
                        window: openConnectPopup(it.service ?? "", {
                          connectionId: it.id,
                          workspaceId: it.vaultId,
                        }),
                        nth: (last?.nth ?? 0) + 1,
                        open: true,
                      })),
                    ),
                  }
                : { onMove: fromMenu(() => setMoveOpen(true)) })}
              onDelete={fromMenu(() => setDeleteOpen(true))}
            />
            <Button
              ref={manageButton}
              variant="outline"
              onClick={() => setManageOpen(true)}
            >
              <SlidersHorizontal aria-hidden="true" />
              Manage
            </Button>
          </div>
        </div>
      </div>

      <ItemFacts
        item={it}
        serviceName={serviceName}
        vaultName={vaultName}
        vaultPersonal={vault.data?.personal ?? false}
        vaultLogoUrl={vault.data?.logoUrl ?? null}
        vaultHref={vaultHref}
        {...(it.kind === "app"
          ? {}
          : {
              onReplace: () => setReplaceOpen(true),
              replaceRef: replaceButton,
            })}
      />

      <ItemAgents orgId={orgId} item={it} />

      <ItemPlainHttp item={it} />

      {it.kind === "app" ? null : (
        <ReplaceValueDialog
          name={it.name}
          description="Agents use the new value from their next request. The old one stays in this key’s versions."
          write={replaceValue}
          // Sent with the version the page read.
          input={(value) => ({ id: it.id, value, version: it.version })}
          open={replaceOpen}
          onOpenChange={setReplaceOpen}
          onCloseAutoFocus={(event) =>
            giveFocusBack(event, replaceButton.current)
          }
        />
      )}
      <ManagePermissionsSheet
        item={manageOpen ? it : null}
        vaultName={vaultName}
        onClose={() => setManageOpen(false)}
        onCloseAutoFocus={(event) => giveFocusBack(event, manageButton.current)}
      />
      <RenameItemDialog
        item={it}
        open={renameOpen}
        onOpenChange={setRenameOpen}
        onCloseAutoFocus={(event) => giveFocusBack(event, menuButton.current)}
      />
      {it.kind === "app" ? (
        reconnect ? (
          <ReconnectAppDialog
            key={reconnect.nth}
            item={it}
            appName={serviceName ?? it.name}
            window={reconnect.window}
            open={reconnect.open}
            onClose={() =>
              setReconnect((last) => (last ? { ...last, open: false } : null))
            }
            onCloseAutoFocus={(event) =>
              giveFocusBack(event, menuButton.current)
            }
          />
        ) : null
      ) : (
        <MoveItemDialog
          orgId={orgId}
          item={it}
          fromName={vaultName}
          open={moveOpen}
          onOpenChange={setMoveOpen}
          onCloseAutoFocus={(event) => giveFocusBack(event, menuButton.current)}
        />
      )}
      <DeleteItemDialog
        item={it}
        warning={deleteItemWarning(vaultName, vault.data?.agentCount ?? null)}
        write={deleteItem}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onCloseAutoFocus={(event) => giveFocusBack(event, menuButton.current)}
        // The item is not asked for again after its delete (`useDeleteItem`),
        // so the page stays as it is until the vault's page replaces it.
        onDeleted={() => router.replace(vaultHref)}
      />
    </div>
  );
};

"use client";

import { useRef, useState } from "react";
import { useDeleteService } from "@/hooks/use-services";
import type { Service } from "@/lib/api/v2-services";
import { openConnectPopup } from "@/lib/connect-popup";
import { giveFocusBack } from "@/lib/focus-back";
import { DeleteServiceDialog } from "./delete-service-dialog";
import { ReconnectAppDialog } from "./reconnect-app-dialog";
import { RenameServiceDialog } from "./rename-service-dialog";
import { ServiceMenu } from "./service-menu";

export interface ServiceActionsProps {
  service: Pick<Service, "id" | "name" | "kind" | "app" | "vaultId">;
  /** The app's name from the catalogue, for Reconnect's words. Null while
   *  it is not known: the service's own name stands in. */
  appName: string | null;
  /** What a delete takes away, and from whom. */
  deleteWarning: string;
  /** The service's panel, when the menu ends its row in a list: the menu
   *  is then the row's, with Edit opening that panel. */
  rowHref?: string;
  /** A link asked to reconnect this app: its dialog is open on arrival.
   *  Nothing happens for a service that is not an app. */
  reconnectAsked?: boolean;
  /** The service is gone. Its dialog has already closed. */
  onDeleted?: () => void;
}

/** A reconnect: the window the press on Reconnect opened, which opening
 *  this is (the dialog starts over for each), and whether it is still up. */
interface Reconnect {
  /** A link asked for it: no window has opened yet. */
  asked?: boolean;
  window: Window | null;
  nth: number;
  open: boolean;
}

/**
 * What a person does to a service, wherever it is drawn: the "more" menu
 * and the dialog each of its lines opens. Rename and Delete for every
 * service, Reconnect for an app. The service's own panel and its row in a
 * vault's list draw this same one, so both do the same.
 */
export const ServiceActions = ({
  service,
  appName,
  deleteWarning,
  rowHref,
  reconnectAsked = false,
  onDeleted = () => undefined,
}: ServiceActionsProps) => {
  const deleteService = useDeleteService();
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // A link that asks for the reconnect opens its dialog. The connect
  // window waits for the person's press: a browser lets none open before.
  const [reconnect, setReconnect] = useState<Reconnect | null>(
    reconnectAsked ? { asked: true, window: null, nth: 0, open: true } : null,
  );
  // The menu's button, kept while the dialog it opened is up: the menu item
  // pressed is gone by the time the dialog closes.
  const menuButton = useRef<HTMLElement | null>(null);
  const fromMenu = (open: () => void) => (opener: HTMLElement | null) => {
    menuButton.current = opener;
    open();
  };
  const backToMenu = (event: Event) => giveFocusBack(event, menuButton.current);
  const isApp = service.kind === "app";

  return (
    <>
      <ServiceMenu
        row={
          rowHref === undefined
            ? undefined
            : { name: service.name, href: rowHref }
        }
        onRename={fromMenu(() => setRenameOpen(true))}
        // Only an app is signed in to again.
        {...(isApp
          ? {
              onReconnect: fromMenu(() =>
                // Opened in this press, so the browser lets it through.
                setReconnect((last) => ({
                  window: openConnectPopup(service.app ?? "", {
                    connectionId: service.id,
                    vaultId: service.vaultId,
                  }),
                  nth: (last?.nth ?? 0) + 1,
                  open: true,
                })),
              ),
            }
          : {})}
        onDelete={fromMenu(() => setDeleteOpen(true))}
      />
      <RenameServiceDialog
        service={service}
        open={renameOpen}
        onOpenChange={setRenameOpen}
        onCloseAutoFocus={backToMenu}
      />
      {isApp && reconnect ? (
        <ReconnectAppDialog
          key={reconnect.nth}
          service={service}
          appName={appName ?? service.name}
          window={reconnect.window}
          asked={reconnect.asked}
          open={reconnect.open}
          onClose={() =>
            setReconnect((last) => (last ? { ...last, open: false } : null))
          }
          onCloseAutoFocus={backToMenu}
        />
      ) : null}
      <DeleteServiceDialog
        service={service}
        warning={deleteWarning}
        write={deleteService}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onCloseAutoFocus={backToMenu}
        onDeleted={onDeleted}
      />
    </>
  );
};

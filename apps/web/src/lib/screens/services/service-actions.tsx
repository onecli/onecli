"use client";

import { useRef, useState } from "react";
import { useDeleteService } from "@/hooks/use-services";
import type { Service } from "@/lib/api/v2-services";
import { giveFocusBack } from "@/lib/focus-back";
import { DeleteServiceDialog } from "./delete-service-dialog";
import { RenameServiceDialog } from "./rename-service-dialog";
import { ServiceMenu } from "./service-menu";
import { useReconnect } from "./use-reconnect";

export interface ServiceActionsProps {
  service: Pick<Service, "id" | "name" | "kind" | "app" | "vaultId">;
  /** The app's name from the catalogue, for Reconnect's words. Null while
   *  it is not known: the service's own name stands in. */
  appName: string | null;
  /** The app connects with a sign-in, for Reconnect's words. False for one
   *  given a key or account details in a form. Null while it is not known:
   *  Reconnect cannot be pressed yet. */
  signsIn?: boolean | null;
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

/**
 * What a person does to a service, wherever it is drawn: the "more" menu
 * and the dialog each of its lines opens. Rename and Delete for every
 * service, Reconnect (or Configure) for an app in its own panel: a row's menu leads there
 * with Edit. The service's own panel and its row in a vault's list draw
 * this same one, so both do the same.
 */
export const ServiceActions = ({
  service,
  appName,
  signsIn = true,
  deleteWarning,
  rowHref,
  reconnectAsked = false,
  onDeleted = () => undefined,
}: ServiceActionsProps) => {
  const deleteService = useDeleteService();
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // The menu's button, kept while the dialog it opened is up: the menu item
  // pressed is gone by the time the dialog closes.
  const menuButton = useRef<HTMLElement | null>(null);
  const fromMenu = (open: () => void) => (opener: HTMLElement | null) => {
    menuButton.current = opener;
    open();
  };
  const backToMenu = (event: Event) => giveFocusBack(event, menuButton.current);
  const isApp = service.kind === "app";
  // An app given its keys in a form is configured, not signed in to again.
  // While that is not known the line reads Reconnect, and cannot be pressed.
  const verb = signsIn === false ? "Configure" : "Reconnect";
  const reconnect = useReconnect({
    service,
    appName,
    signsIn,
    verb,
    asked: isApp && reconnectAsked,
  });

  return (
    <>
      <ServiceMenu
        row={
          rowHref === undefined
            ? undefined
            : { name: service.name, href: rowHref }
        }
        onRename={fromMenu(() => setRenameOpen(true))}
        // Only an app is signed in to again, and from its own panel.
        {...(isApp && rowHref === undefined
          ? { onReconnect: reconnect.start, reconnectLabel: verb }
          : {})}
        onDelete={fromMenu(() => setDeleteOpen(true))}
      />
      <RenameServiceDialog
        service={service}
        open={renameOpen}
        onOpenChange={setRenameOpen}
        onCloseAutoFocus={backToMenu}
      />
      {reconnect.dialog}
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

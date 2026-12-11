"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { SlidersHorizontal } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import { appById, useApps } from "@/hooks/use-apps";
import {
  useDeleteService,
  useService,
  useReplaceServiceValue,
} from "@/hooks/use-services";
import { useVault } from "@/hooks/use-vaults";
import { servicePath, vaultPath } from "@/lib/navigation";
import { LLM_PROVIDERS } from "@/lib/screens/add-service/add-service-words";
import { openConnectPopup } from "@/lib/connect-popup";
import { DeleteServiceDialog } from "@/lib/screens/services/delete-service-dialog";
import { ServiceMenu } from "@/lib/screens/services/service-menu";
import { ServicePlainHttp } from "@/lib/screens/services/service-plain-http";
import { ServiceTags } from "@/lib/screens/services/service-tags";
import { ServiceTile } from "@/lib/screens/services/service-tile";
import { PermissionSummary } from "@/lib/screens/services/permission-summary";
import {
  deleteServiceWarning,
  summaryWords,
} from "@/lib/screens/services/service-words";
import { ManagePermissionsSheet } from "@/lib/screens/services/manage-permissions-sheet";
import { MoveServiceDialog } from "@/lib/screens/services/move-service-dialog";
import { ReconnectAppDialog } from "@/lib/screens/services/reconnect-app-dialog";
import { RenameServiceDialog } from "@/lib/screens/services/rename-service-dialog";
import { ReplaceValueDialog } from "@/lib/screens/services/replace-value-dialog";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ScreenTrail } from "@/lib/screens/screen-trail";
import { ServiceSessions } from "./service-sessions";
import { ServiceFacts } from "./service-facts";
import { ServiceScreenSkeleton } from "./service-screen-skeleton";

export interface ServiceScreenProps {
  orgId: string;
  /** The vault the address names. */
  vaultId: string;
  serviceId: string;
  /** A link asked to reconnect this app (`?reconnect=1`): its dialog
   *  opens on arrival. Nothing happens for a service that is not an app. */
  reconnect?: boolean;
  /** Open with what agents may do with the service showing: a
   *  short link's `?service=` asked for it. */
  permissions?: boolean;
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
  /** A link asked for it: no window has opened yet. */
  asked?: boolean;
  window: Window | null;
  nth: number;
  open: boolean;
}

/**
 * One service: what it is, and what agents may do with it. A service the API
 * will not answer for (deleted, moved out of reach, or not the person's)
 * is "Not found", whichever.
 */
export const ServiceScreen = ({
  orgId,
  vaultId,
  serviceId,
  reconnect: askedReconnect = false,
  permissions: askedPermissions = false,
}: ServiceScreenProps) => {
  const router = useRouter();
  const service = useService(serviceId);
  // The vault's name and agent count. The page works without them.
  const vault = useVault(service.data?.vaultId ?? "", {
    enabled: service.data !== undefined,
  });
  // The app's name, and whether it is a database: a service carries only
  // the app's id. The page works without them.
  const apps = useApps({ enabled: service.data?.kind === "app" });
  const replaceValue = useReplaceServiceValue();
  const deleteService = useDeleteService();
  const [manageOpen, setManageOpen] = useState(askedPermissions);
  const [renameOpen, setRenameOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  // A link that asks for the reconnect opens its dialog. The connect
  // window waits for the person's press: a browser lets none open before.
  const [reconnect, setReconnect] = useState<Reconnect | null>(
    askedReconnect ? { asked: true, window: null, nth: 0, open: true } : null,
  );
  const manageButton = useRef<HTMLButtonElement | null>(null);
  const replaceButton = useRef<HTMLButtonElement | null>(null);
  // The menu's button, kept while the dialog it opened is up: the menu item
  // pressed is gone by the time the dialog closes.
  const menuButton = useRef<HTMLElement | null>(null);
  const fromMenu = (open: () => void) => (opener: HTMLElement | null) => {
    menuButton.current = opener;
    open();
  };

  // The address names one vault and the service is in another: it was
  // moved (from this page, or elsewhere since the link was made), or the
  // address was typed by hand. The address follows the service, so the
  // header, the sidebar and the address name one vault. The page itself
  // stays drawn: what is open on it (a dialog, a sheet) is kept.
  const elsewhere =
    service.data !== undefined && service.data.vaultId !== vaultId
      ? servicePath(orgId, service.data.vaultId, service.data.id)
      : null;
  useEffect(() => {
    if (elsewhere !== null) router.replace(elsewhere);
  }, [elsewhere, router]);

  if (service.isPending) return <ServiceScreenSkeleton />;
  if (service.isError)
    return isNotYours(service.error) ? (
      <ScreenNotFound />
    ) : (
      <ScreenError
        title="Could not load this service"
        requestId={requestIdOf(service.error)}
        onRetry={() => void service.refetch()}
        retrying={service.isFetching}
      />
    );

  const it = service.data;
  const vaultName = vault.data?.name ?? null;
  const vaultHref = vaultPath(orgId, it.vaultId);
  const servicesHref = vaultPath(orgId, it.vaultId, "services");
  const app = it.kind === "app" ? appById(apps.data, it.app) : null;
  const appName =
    app?.name ??
    LLM_PROVIDERS.find((provider) => provider.id === it.app)?.name ??
    null;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <ScreenTrail
          steps={[
            { label: "Services", href: servicesHref },
            { label: it.name },
          ]}
        />
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <ServiceTile service={it} app={app} />
            <h1 className="min-w-0 text-xl font-semibold tracking-tight break-words">
              {it.name}
            </h1>
            <ServiceTags service={it} />
            {/* The level, first thing after the kind. It opens the control
                that changes it. */}
            <button
              type="button"
              aria-label={`What agents may do: ${summaryWords(it.permissionSummary).text}. Change`}
              onClick={() => setManageOpen(true)}
              className="focus-visible:ring-ring/50 inline-flex max-w-full outline-none focus-visible:ring-[3px]"
            >
              <PermissionSummary summary={it.permissionSummary} />
            </button>
            {app?.database ? <Badge variant="outline">Database</Badge> : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <ServiceMenu
              onRename={fromMenu(() => setRenameOpen(true))}
              // An app cannot be moved: it is connected again in the other
              // vault. So an app has no Move, and only an app has Reconnect.
              {...(it.kind === "app"
                ? {
                    onReconnect: fromMenu(() =>
                      // Opened in this press, so the browser lets it through.
                      setReconnect((last) => ({
                        window: openConnectPopup(it.app ?? "", {
                          connectionId: it.id,
                          vaultId: it.vaultId,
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

      <ServiceFacts
        service={it}
        appName={appName}
        vaultName={vaultName}
        vaultLogoUrl={vault.data?.logoUrl ?? null}
        vaultColor={vault.data?.color ?? null}
        vaultHref={vaultHref}
        {...(it.kind === "app"
          ? {}
          : {
              onReplace: () => setReplaceOpen(true),
              replaceRef: replaceButton,
            })}
      />

      <ServiceSessions orgId={orgId} service={it} />

      <ServicePlainHttp service={it} />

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
        service={manageOpen ? it : null}
        vaultName={vaultName}
        onClose={() => setManageOpen(false)}
        onCloseAutoFocus={(event) => giveFocusBack(event, manageButton.current)}
      />
      <RenameServiceDialog
        service={it}
        open={renameOpen}
        onOpenChange={setRenameOpen}
        onCloseAutoFocus={(event) => giveFocusBack(event, menuButton.current)}
      />
      {it.kind === "app" ? (
        reconnect ? (
          <ReconnectAppDialog
            key={reconnect.nth}
            service={it}
            appName={appName ?? it.name}
            window={reconnect.window}
            asked={reconnect.asked}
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
        <MoveServiceDialog
          orgId={orgId}
          service={it}
          fromName={vaultName}
          open={moveOpen}
          onOpenChange={setMoveOpen}
          onCloseAutoFocus={(event) => giveFocusBack(event, menuButton.current)}
        />
      )}
      <DeleteServiceDialog
        service={it}
        warning={deleteServiceWarning(
          vaultName,
          vault.data?.sessionCount ?? null,
        )}
        write={deleteService}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onCloseAutoFocus={(event) => giveFocusBack(event, menuButton.current)}
        // The service is not asked for again after its delete (`useDeleteService`),
        // so the page stays as it is until the vault's page replaces it.
        onDeleted={() => router.replace(servicesHref)}
      />
    </div>
  );
};

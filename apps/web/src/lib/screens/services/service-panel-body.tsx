"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@onecli/ui/components/badge";
import {
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@onecli/ui/components/sheet";
import { Tabs, TabsContent, TabsTrigger } from "@onecli/ui/components/tabs";
import { cn } from "@onecli/ui/lib/utils";
import { appById, useApps } from "@/hooks/use-apps";
import { useService, useReplaceServiceValue } from "@/hooks/use-services";
import { useVault } from "@/hooks/use-vaults";
import { giveFocusBack } from "@/lib/focus-back";
import { SlidingTabsList } from "@/lib/components/sliding-tabs-list";
import {
  SERVICE_PANEL_TABS,
  servicePath,
  vaultPath,
  type ServicePanelTab,
} from "@/lib/navigation";
import { LLM_PROVIDERS } from "@/lib/screens/add-service/add-service-words";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { PermissionSummary } from "./permission-summary";
import { ReplaceValueDialog } from "./replace-value-dialog";
import { ServiceActions } from "./service-actions";
import { ServiceFacts } from "./service-facts";
import { SERVICE_PANEL_TAB_WORDS } from "./service-panel-place";
import { ServicePanelSkeleton } from "./service-panel-skeleton";
import { ServicePermissions } from "./service-permissions";
import { permissionsNote } from "./service-permissions-editor";
import { ServicePlainHttp } from "./service-plain-http";
import { ServiceRest } from "./service-rest";
import { ServiceSessions } from "./service-sessions";
import { ServiceTags } from "./service-tags";
import { ServiceTile } from "./service-tile";
import { deleteServiceWarning, summaryWords } from "./service-words";

export interface ServicePanelBodyProps {
  orgId: string;
  /** The vault whose Services the panel is over. */
  vaultId: string;
  serviceId: string;
  /** The open tab, as the address names it. */
  tab: ServicePanelTab;
  /** A link asked to reconnect this app: its dialog is open on arrival. */
  reconnectAsked: boolean;
  onTab: (tab: ServicePanelTab) => void;
  onClose: () => void;
  /** The service was deleted: the panel has nothing to show. */
  onGone: () => void;
}

/** A tab of the panel: a column as tall as the panel, whose content
 *  scrolls under the header and the tabs. */
const TAB = "min-h-0 flex-1 data-[state=inactive]:hidden";

/**
 * What `ServicePanel` shows of one service: its header (tile, name, tags,
 * level and menu), then its Details and Permissions tabs. Painted from the
 * service's row in a list the moment it opens, while its own read is on
 * its way.
 */
export const ServicePanelBody = ({
  orgId,
  vaultId,
  serviceId,
  tab,
  reconnectAsked,
  onTab,
  onClose,
  onGone,
}: ServicePanelBodyProps) => {
  const router = useRouter();
  const service = useService(serviceId);
  // The vault's name and agent count. The panel works without them.
  const vault = useVault(service.data?.vaultId ?? "", {
    enabled: service.data !== undefined,
  });
  // The app's name, and whether it is a database: a service carries only
  // the app's id. The panel works without them.
  const apps = useApps({ enabled: service.data?.kind === "app" });
  const replaceValue = useReplaceServiceValue();
  const [replaceOpen, setReplaceOpen] = useState(false);
  const replaceButton = useRef<HTMLButtonElement | null>(null);

  // The address names one vault and the service is in another: it was
  // moved since the link was made (the API and the CLI move a key), or
  // the address was typed by hand. The address follows the service, to
  // its panel over its own vault's Services.
  const elsewhere =
    service.data !== undefined && service.data.vaultId !== vaultId
      ? servicePath(orgId, service.data.vaultId, service.data.id, { tab })
      : null;
  useEffect(() => {
    if (elsewhere !== null) router.replace(elsewhere);
  }, [elsewhere, router]);

  if (service.isPending)
    return (
      <>
        <SheetTitle className="sr-only">Service</SheetTitle>
        <ServicePanelSkeleton />
        <span className="sr-only">Loading the service</span>
      </>
    );
  // One picture for deleted, moved out of reach and not the person's.
  if (service.isError && isNotYours(service.error))
    return (
      <SheetHeader>
        <SheetTitle>Service not found</SheetTitle>
        <SheetDescription>
          This vault has no such service, or you cannot use it.
        </SheetDescription>
      </SheetHeader>
    );
  if (service.isError)
    return (
      <>
        <SheetHeader>
          <SheetTitle className="sr-only">Service</SheetTitle>
        </SheetHeader>
        <div className="p-4">
          <ScreenError
            title="Could not load this service"
            requestId={requestIdOf(service.error)}
            onRetry={() => void service.refetch()}
            retrying={service.isFetching}
          />
        </div>
      </>
    );

  const it = service.data;
  const vaultName = vault.data?.name ?? null;
  const app = it.kind === "app" ? appById(apps.data, it.app) : null;
  const appName =
    app?.name ??
    LLM_PROVIDERS.find((provider) => provider.id === it.app)?.name ??
    null;
  // An app given its keys in a form has only that form. One that signs in
  // can offer a form beside it (Attio), and only the service's own read says
  // which this connection used. Null until both reads have said.
  const appPending = it.kind === "app" && apps.isPending;
  const signsIn =
    it.connectedWith || (app && app.connection !== "oauth")
      ? false
      : appPending || (it.kind === "app" && service.isPlaceholderData)
        ? null
        : true;

  return (
    <>
      <SheetHeader className="gap-3 pr-12">
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <ServiceTile service={it} app={app} />
            <SheetTitle className="min-w-0 text-lg font-semibold tracking-tight break-words">
              {it.name}
            </SheetTitle>
            <ServiceTags service={it} />
            {/* The level, first thing after the kind. It opens the tab
                that changes it. */}
            <button
              type="button"
              aria-label={`What agents may do: ${summaryWords(it.permissionSummary).text}. Change`}
              onClick={() => onTab("permissions")}
              className="focus-visible:ring-ring/50 inline-flex max-w-full outline-none focus-visible:ring-[3px]"
            >
              <PermissionSummary summary={it.permissionSummary} />
            </button>
            {app?.database ? <Badge variant="outline">Database</Badge> : null}
          </div>
          <div className="flex shrink-0 items-center">
            <ServiceActions
              service={it}
              appName={appName}
              signsIn={signsIn}
              deleteWarning={deleteServiceWarning(
                vaultName,
                vault.data?.sessionCount ?? null,
              )}
              reconnectAsked={reconnectAsked}
              // The service is not asked for again after its delete
              // (`useDeleteService`): the panel closes over the list,
              // which reads again without it.
              onDeleted={onGone}
            />
          </div>
        </div>
      </SheetHeader>

      <Tabs
        value={tab}
        onValueChange={(next) =>
          onTab(SERVICE_PANEL_TABS.find((known) => known === next) ?? tab)
        }
        className="min-h-0 flex-1 gap-0"
      >
        <div className="px-4">
          <SlidingTabsList active={tab} aria-label={`Sections of ${it.name}`}>
            {SERVICE_PANEL_TABS.map((value) => (
              <TabsTrigger key={value} value={value}>
                {SERVICE_PANEL_TAB_WORDS[value]}
              </TabsTrigger>
            ))}
          </SlidingTabsList>
        </div>
        <TabsContent value="details" className={cn(TAB, "overflow-y-auto")}>
          <div className="flex flex-col gap-6 p-4">
            <ServiceRest service={it} />
            <ServiceFacts
              service={it}
              // The list's row stands in until the service's own read
              // lands: the lines only that read has keep their place.
              pending={service.isPlaceholderData}
              appName={appName}
              appPending={appPending}
              vaultName={vaultName}
              vaultLogoUrl={vault.data?.logoUrl ?? null}
              vaultColor={vault.data?.color ?? null}
              vaultHref={vaultPath(orgId, it.vaultId)}
              signsIn={signsIn}
              onReplace={() => setReplaceOpen(true)}
              replaceRef={replaceButton}
            />
            <ServiceSessions orgId={orgId} service={it} />
            <ServicePlainHttp service={it} />
          </div>
        </TabsContent>
        {/* What agents may do, with the controls a list's sheet had: an
            app's tools in their groups, or a key's one level. Nothing is
            sent until Save, and a change not saved goes with the tab. */}
        <TabsContent value="permissions" className={cn(TAB, "flex flex-col")}>
          <ServicePermissions
            key={it.id}
            service={it}
            appName={appName}
            signsIn={signsIn}
            vaultName={vaultName}
            layout="sheet"
            onCancel={onClose}
            lead={
              <p className="text-muted-foreground px-4 pt-4 text-sm">
                {permissionsNote(vaultName)}
              </p>
            }
          />
        </TabsContent>
      </Tabs>

      {it.kind === "app" ? null : (
        <ReplaceValueDialog
          name={it.name}
          description="Agents use the new value from their next request. The old one stays in this key’s versions."
          write={replaceValue}
          // Sent with the version the panel read.
          input={(value) => ({ id: it.id, value, version: it.version })}
          vaultId={it.vaultId}
          open={replaceOpen}
          onOpenChange={setReplaceOpen}
          onCloseAutoFocus={(event) =>
            giveFocusBack(event, replaceButton.current)
          }
        />
      )}
    </>
  );
};

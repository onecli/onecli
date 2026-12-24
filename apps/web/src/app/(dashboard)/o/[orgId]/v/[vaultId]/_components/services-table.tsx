"use client";

import { useMemo } from "react";
import { Settings2 } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { appById, useApps } from "@/hooks/use-apps";
import { useLlmKeyRests } from "@/hooks/use-llm-key-rests";
import type { Service } from "@/lib/api/v2-services";
import { InPlaceLink } from "@/lib/components/in-place-link";
import { restingUntil } from "@/lib/screens/services/llm-rest-words";
import { PermissionAccess } from "@/lib/screens/services/permission-access";
import { ReconnectAppButton } from "@/lib/screens/services/reconnect-app-button";
import { ServiceActions } from "@/lib/screens/services/service-actions";
import { ServiceName } from "@/lib/screens/services/service-name";
import { useServicePanel } from "@/lib/screens/services/service-panel-place";
import {
  deleteServiceWarning,
  sortedServices,
  unusedFlag,
} from "@/lib/screens/services/service-words";
import { WorksOnChip } from "@/lib/screens/services/works-on-chip";
import { SERVICES_TABLE_CLASS, ServicesTableHead } from "./services-table-head";
import { ServicesTableSkeleton } from "./services-table-skeleton";

export interface ServicesTableProps {
  /** The vault the rows are of. */
  vaultId: string;
  /** The page's rows. `undefined` while the first answer is on its way. */
  services: Service[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** The second column's word, as the open tab names it. */
  column?: string;
  /** The vault's name, for a delete's warning. Null while not known. */
  vaultName?: string | null;
  /** How many agent sessions are live on the vault, for a delete's
   *  warning. Null while not known. */
  sessionCount?: number | null;
  /** The time the unused flag is measured from. Now, unless a test pins it. */
  now?: Date;
}

/**
 * A vault's services. Its columns are what `GET /v2/vaults/{id}/services`
 * returns, in kind order: apps, then LLM keys, then API keys, each by
 * name. Permissions says what agents may do with each, as Read and Write
 * (`PermissionAccess`). In a narrow table the hosts and Manage give way,
 * and the name, Read and Write, and the row's menu stay. The name opens
 * the service's panel over this list (`ServicePanel`), Read and Write and
 * Manage open it on Permissions, and the menu is the service's own, as in
 * that panel (`ServiceActions`). Each of those links is this page's
 * address with the panel added, so the list under it keeps its kind and
 * its page. An app's row shows the app's mark and name, read from the
 * catalogue: the service carries only the app's id. The rows wait for its
 * first read, so an app never shows a key before its mark. An app that
 * must be signed in to again has its own Reconnect, on every screen, beside
 * the tag that says so: in a column of its own it would narrow every name. A
 * resting LLM key says until when beside its name; the rests are read only
 * when the rows hold an LLM key.
 */
export const ServicesTable = ({
  vaultId,
  services,
  stale = false,
  column = "Works on",
  vaultName = null,
  sessionCount = null,
  now = new Date(),
}: ServicesTableProps) => {
  const { hrefOf } = useServicePanel();
  const hasApp = services?.some((service) => service.kind === "app") ?? false;
  const apps = useApps({ enabled: hasApp });
  const hasLlmKey =
    services?.some((service) => service.kind === "llm_key") ?? false;
  const { rests } = useLlmKeyRests(vaultId, hasLlmKey);
  const sorted = useMemo(
    () => (services ? sortedServices(services) : undefined),
    [services],
  );
  // A failed catalogue read is not pending: the rows show, with a key.
  const rows = hasApp && apps.isPending ? undefined : sorted;

  if (rows === undefined)
    return (
      <div aria-busy="true">
        <ServicesTableSkeleton column={column} />
        <span className="sr-only">Loading services</span>
      </div>
    );

  return (
    // No dimming while a new answer loads: faded text would drop under AA.
    <div className={SERVICES_TABLE_CLASS} aria-busy={stale}>
      <Table>
        <ServicesTableHead column={column} />
        <TableBody>
          {rows.map((service) => {
            const rest = rests.get(service.id);
            const appName = appById(apps.data, service.app)?.name ?? null;
            return (
              <TableRow key={service.id}>
                <TableCell className="max-w-0 whitespace-normal">
                  <ServiceName
                    service={service}
                    apps={apps.data}
                    href={hrefOf(service.id)}
                    inPlace
                  >
                    {service.state === "reauth_required" ? (
                      // Over the name's link, which reaches across the cell.
                      <span className="relative inline-flex">
                        <ReconnectAppButton
                          service={service}
                          appName={appName}
                          size="xs"
                        />
                      </span>
                    ) : null}
                    {rest ? (
                      <Badge variant="ask">
                        {restingUntil(rest.until, now)}
                      </Badge>
                    ) : null}
                    {unusedFlag(service, now) ? (
                      <Badge variant="outline">
                        {unusedFlag(service, now)}
                      </Badge>
                    ) : null}
                  </ServiceName>
                </TableCell>
                <TableCell className="hidden max-w-0 @2xl:table-cell">
                  <WorksOnChip hosts={service.hosts} />
                </TableCell>
                <TableCell>
                  <PermissionAccess
                    service={service}
                    href={hrefOf(service.id, "permissions")}
                  />
                </TableCell>
                <TableCell className="py-1">
                  <div className="flex items-center justify-end gap-1">
                    <Button
                      asChild
                      variant="ghost"
                      size="sm"
                      className="text-muted-foreground hover:text-foreground hidden @lg:inline-flex"
                    >
                      <InPlaceLink
                        href={hrefOf(service.id, "permissions")}
                        aria-label={`Manage permissions of ${service.name}`}
                      >
                        <Settings2 aria-hidden="true" />
                        Manage
                      </InPlaceLink>
                    </Button>
                    <ServiceActions
                      service={service}
                      appName={appName}
                      deleteWarning={deleteServiceWarning(
                        vaultName,
                        sessionCount,
                      )}
                      rowHref={hrefOf(service.id)}
                    />
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
};

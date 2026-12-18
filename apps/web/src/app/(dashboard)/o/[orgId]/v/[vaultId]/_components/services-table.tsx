"use client";

import { useMemo, useRef, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import {
  Table,
  TableBody,
  TableCell,
  TableRow,
} from "@onecli/ui/components/table";
import { useApps } from "@/hooks/use-apps";
import type { Service } from "@/lib/api/v2-services";
import { servicePath } from "@/lib/navigation";
import { ServiceName } from "@/lib/screens/services/service-name";
import {
  sortedServices,
  unusedFlag,
} from "@/lib/screens/services/service-words";
import { ManagePermissionsSheet } from "@/lib/screens/services/manage-permissions-sheet";
import { WorksOnChip } from "@/lib/screens/services/works-on-chip";
import { SERVICES_TABLE_CLASS, ServicesTableHead } from "./services-table-head";
import { ServicesTableSkeleton } from "./services-table-skeleton";

export interface ServicesTableProps {
  orgId: string;
  /** The page's rows. `undefined` while the first answer is on its way. */
  services: Service[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** The second column's word, as the open tab names it. */
  column?: string;
  /** The vault's name, for the permissions sheet. Null while not known. */
  vaultName?: string | null;
  /** The time the unused flag is measured from. Now, unless a test pins it. */
  now?: Date;
}

/**
 * A vault's services. Its columns are what `GET /v2/vaults/{id}/services`
 * returns, in kind order: apps, then LLM keys, then API keys, each by
 * name. On a narrow screen the hosts give way, and the name and
 * Manage stay. An app's row shows the app's mark and name, read from
 * the catalogue: the service carries only the app's id. The rows wait for
 * its first read, so an app never shows a key before its mark.
 */
export const ServicesTable = ({
  orgId,
  services,
  stale = false,
  column = "Works on",
  vaultName = null,
  now = new Date(),
}: ServicesTableProps) => {
  const hasApp = services?.some((service) => service.kind === "app") ?? false;
  const apps = useApps({ enabled: hasApp });
  const [managed, setManaged] = useState<Service | null>(null);
  // The Manage button that opened the sheet: the keyboard goes back to it.
  const opener = useRef<HTMLElement | null>(null);
  const manage = (service: Service, from: HTMLElement) => {
    opener.current = from;
    setManaged(service);
  };
  const returnFocus = (event: Event) => {
    if (!opener.current?.isConnected) return;
    event.preventDefault();
    opener.current.focus();
  };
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
          {rows.map((service) => (
            <TableRow key={service.id}>
              <TableCell className="max-w-0 whitespace-normal">
                <ServiceName
                  service={service}
                  apps={apps.data}
                  href={servicePath(orgId, service.vaultId, service.id)}
                >
                  {unusedFlag(service, now) ? (
                    <Badge variant="outline">{unusedFlag(service, now)}</Badge>
                  ) : null}
                </ServiceName>
              </TableCell>
              <TableCell className="hidden max-w-0 md:table-cell">
                <WorksOnChip hosts={service.hosts} />
              </TableCell>
              <TableCell className="text-right">
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground hover:text-foreground"
                  aria-label={`Manage permissions of ${service.name}`}
                  onClick={(event) => manage(service, event.currentTarget)}
                >
                  <SlidersHorizontal aria-hidden="true" />
                  Manage
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <ManagePermissionsSheet
        service={managed}
        vaultName={vaultName}
        onClose={() => setManaged(null)}
        onCloseAutoFocus={returnFocus}
      />
    </div>
  );
};

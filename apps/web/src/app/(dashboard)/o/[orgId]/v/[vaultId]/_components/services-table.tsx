"use client";

import { useMemo, useRef, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@onecli/ui/components/table";
import { useApps } from "@/hooks/use-apps";
import type { Service } from "@/lib/api/v2-services";
import { servicePath } from "@/lib/navigation";
import { ServiceName } from "@/lib/screens/services/service-name";
import { ServiceNameSkeleton } from "@/lib/screens/services/service-name-skeleton";
import {
  sortedServices,
  unusedFlag,
} from "@/lib/screens/services/service-words";
import { ManagePermissionsSheet } from "@/lib/screens/services/manage-permissions-sheet";
import { WorksOnChip } from "@/lib/screens/services/works-on-chip";

export interface ServicesTableProps {
  orgId: string;
  /** The page's rows. `undefined` while the first answer is on its way. */
  services: Service[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** The vault's name, for the permissions sheet. Null while not known. */
  vaultName?: string | null;
  /** The time the unused flag is measured from. Now, unless a test pins it. */
  now?: Date;
}

const SKELETON_ROWS = [0, 1, 2, 3];

/**
 * A vault's services. Its columns are what `GET /v2/vaults/{id}/services`
 * returns, in kind order: apps, then LLM keys, then API keys, each by
 * name. On a narrow screen the app gives way, and the name and
 * Manage stay. An app's row shows the app's mark and name, read from
 * the catalogue: the service carries only the app's id. The rows wait for
 * its first read, so an app never shows a key before its mark.
 */
export const ServicesTable = ({
  orgId,
  services,
  stale = false,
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

  return (
    // No dimming while a new answer loads: faded text would drop under AA.
    <div
      className="bg-card w-full max-w-[60rem] overflow-hidden rounded-lg border"
      aria-busy={rows === undefined || stale}
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-[46%]">Service</TableHead>
            <TableHead className="hidden md:table-cell">App</TableHead>
            <TableHead className="w-32 text-right sm:w-36">
              Permissions
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows === undefined
            ? SKELETON_ROWS.map((row) => (
                // A real row's shape: tile, name over its subtitle, the
                // app chip, Manage.
                <TableRow key={row} aria-hidden="true">
                  <TableCell>
                    <ServiceNameSkeleton />
                  </TableCell>
                  <TableCell className="hidden md:table-cell">
                    <Skeleton className="h-5 w-32 rounded-none" />
                  </TableCell>
                  <TableCell className="text-right">
                    <Skeleton className="ml-auto h-8 w-24" />
                  </TableCell>
                </TableRow>
              ))
            : rows.map((service) => (
                <TableRow key={service.id}>
                  <TableCell className="max-w-0 whitespace-normal">
                    <ServiceName
                      service={service}
                      apps={apps.data}
                      href={servicePath(orgId, service.vaultId, service.id)}
                    >
                      {unusedFlag(service, now) ? (
                        <Badge variant="outline">
                          {unusedFlag(service, now)}
                        </Badge>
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
      {rows === undefined ? (
        <span className="sr-only">Loading services</span>
      ) : null}
      <ManagePermissionsSheet
        service={managed}
        vaultName={vaultName}
        onClose={() => setManaged(null)}
        onCloseAutoFocus={returnFocus}
      />
    </div>
  );
};

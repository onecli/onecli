"use client";

import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@onecli/ui/components/table";
import type { Service } from "@/lib/api/v2-services";
import { ServiceTags } from "@/lib/screens/services/service-tags";
import { dayOf, purgeWords } from "@/lib/screens/services/service-words";
import { DeletedServiceActions } from "./deleted-service-actions";

export interface DeletedServicesTableProps {
  /** The page's rows. `undefined` while the first answer is on its way. */
  services: Service[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** The time the days left are counted from. Now, unless a test pins it. */
  now?: Date;
}

const SKELETON_ROWS = [0, 1, 2];

/**
 * A vault's deleted services: when each was deleted, when it goes for good,
 * and its two buttons. A deleted service has no page of its own, so its name
 * is not a link.
 *
 * The columns follow the table's own width (a container query), not the
 * screen's: the table lives in a dialog, which stays narrow on a wide
 * screen. In the dialog the service takes the room, with when it goes for
 * good under its name; the "Deleted forever" column joins only where the
 * table is wide enough to give the service room beside it.
 */
export const DeletedServicesTable = ({
  services,
  stale = false,
  now = new Date(),
}: DeletedServicesTableProps) => (
  <div
    className="bg-card @container overflow-hidden rounded-lg border"
    aria-busy={services === undefined || stale}
  >
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Service</TableHead>
          <TableHead className="hidden w-32 @2xl:table-cell">Deleted</TableHead>
          <TableHead className="hidden w-72 @5xl:table-cell">
            Deleted forever
          </TableHead>
          <TableHead className="w-36 text-right @md:w-64">
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {services === undefined
          ? SKELETON_ROWS.map((row) => (
              <TableRow key={row}>
                <TableCell colSpan={4}>
                  <Skeleton className="h-5 w-full" />
                </TableCell>
              </TableRow>
            ))
          : services.map((service) => (
              <TableRow key={service.id}>
                <TableCell className="max-w-0 whitespace-normal">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span
                      className="min-w-0 truncate text-sm font-medium"
                      title={service.name}
                    >
                      {service.name}
                    </span>
                    <ServiceTags service={service} />
                  </div>
                  {/* In a narrow table the date columns give way to this. */}
                  <p className="text-muted-foreground mt-1 text-xs @5xl:hidden">
                    {purgeWords(service.purgeAt, now)}
                  </p>
                </TableCell>
                <TableCell className="text-muted-foreground hidden text-sm @2xl:table-cell">
                  {service.deletedAt ? dayOf(service.deletedAt) : ""}
                </TableCell>
                <TableCell className="text-muted-foreground hidden text-sm @5xl:table-cell">
                  {purgeWords(service.purgeAt, now)}
                </TableCell>
                <TableCell className="text-right">
                  <DeletedServiceActions service={service} />
                </TableCell>
              </TableRow>
            ))}
      </TableBody>
    </Table>
  </div>
);

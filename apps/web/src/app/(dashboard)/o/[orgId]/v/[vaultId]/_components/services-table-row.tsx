"use client";

import { Settings2 } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import { TableCell, TableRow } from "@onecli/ui/components/table";
import { appById } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import type { LlmKeyRest } from "@/lib/api/v2-llm-key-rests";
import type { Service } from "@/lib/api/v2-services";
import { InPlaceLink } from "@/lib/components/in-place-link";
import type { ServicePanelTab } from "@/lib/navigation";
import { restingUntil } from "@/lib/screens/services/llm-rest-words";
import { PermissionAccess } from "@/lib/screens/services/permission-access";
import { ReconnectAppButton } from "@/lib/screens/services/reconnect-app-button";
import { ServiceActions } from "@/lib/screens/services/service-actions";
import { ServiceName } from "@/lib/screens/services/service-name";
import { unusedFlag } from "@/lib/screens/services/service-words";
import { WorksOnChip } from "@/lib/screens/services/works-on-chip";

export interface ServicesTableRowProps {
  service: Service;
  /** The catalogue, for an app's mark and name. */
  apps?: readonly App[];
  /** This page with a service's panel over it. */
  hrefOf: (id: string, tab?: ServicePanelTab) => string;
  /** The LLM key's rest, while it has one. */
  rest?: LlmKeyRest;
  /** What a delete takes away, for the menu's warning. */
  deleteWarning: string;
  /** The time the unused flag is measured from. */
  now: Date;
}

/**
 * One service in a vault's table. The name opens the service's panel over
 * the list (`ServicePanel`), Read and Write and Manage open it on
 * Permissions, and the menu is the service's own, as in that panel
 * (`ServiceActions`). An app that must be signed in to again has its own
 * Reconnect, on every screen, beside the tag that says so: in a column of
 * its own it would narrow every name. A resting LLM key says until when
 * beside its name.
 */
export const ServicesTableRow = ({
  service,
  apps,
  hrefOf,
  rest,
  deleteWarning,
  now,
}: ServicesTableRowProps) => {
  const appName = appById(apps, service.app)?.name ?? null;
  const unused = unusedFlag(service, now);
  const permissionsHref = hrefOf(service.id, "permissions");
  return (
    <TableRow>
      <TableCell className="max-w-0 whitespace-normal">
        <ServiceName
          service={service}
          apps={apps}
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
            <Badge variant="ask">{restingUntil(rest.until, now)}</Badge>
          ) : null}
          {unused ? <Badge variant="outline">{unused}</Badge> : null}
        </ServiceName>
      </TableCell>
      <TableCell className="hidden max-w-0 @2xl:table-cell">
        <WorksOnChip hosts={service.hosts} />
      </TableCell>
      <TableCell>
        <PermissionAccess service={service} href={permissionsHref} />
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
              href={permissionsHref}
              aria-label={`Manage permissions of ${service.name}`}
            >
              <Settings2 aria-hidden="true" />
              Manage
            </InPlaceLink>
          </Button>
          <ServiceActions
            service={service}
            appName={appName}
            deleteWarning={deleteWarning}
            rowHref={hrefOf(service.id)}
          />
        </div>
      </TableCell>
    </TableRow>
  );
};

"use client";

import { appById } from "@/hooks/use-apps";
import { useCatalogApps, useVaultPickServices } from "@/hooks/use-vault-pick";
import { ServiceTile } from "@/lib/screens/services/service-tile";
import { serviceLabel } from "@/lib/screens/sessions/session-service-icons";

export interface ClaimUsesProps {
  agent: string;
  organizationId: string;
  /** The vault picked. Unset: a new one, which holds nothing yet. */
  vaultId: string | undefined;
}

/** Past this many logos, the last place counts the rest. */
const MOST_LOGOS = 6;

/**
 * One row of what the agent will use in the vault picked: "Muse will use:"
 * and a logo for each service, named on hover and to a screen reader.
 * Nothing shows while it loads, when it fails, or when the vault is empty.
 */
export const ClaimUses = ({
  agent,
  organizationId,
  vaultId,
}: ClaimUsesProps) => {
  const services = useVaultPickServices(organizationId, vaultId);
  const apps = useCatalogApps(organizationId);
  const list = services.data?.data ?? [];
  if (vaultId === undefined || list.length === 0) return null;
  // The vault holds more than the page read: the count says so.
  const past = Boolean(services.data?.nextCursor);
  const shown =
    list.length > MOST_LOGOS || past ? list.slice(0, MOST_LOGOS - 1) : list;
  const rest = list.length - shown.length;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-sm">
      <span className="text-muted-foreground" translate="no">
        {agent} will use:
      </span>
      <ul className="flex flex-wrap items-center gap-1">
        {shown.map((service) => (
          <li
            key={service.id}
            className="flex"
            title={serviceLabel(service, apps.data)}
          >
            <ServiceTile
              size="sm"
              service={service}
              app={
                service.kind === "app" && service.app
                  ? appById(apps.data, service.app)
                  : null
              }
            />
            <span className="sr-only">{serviceLabel(service, apps.data)}</span>
          </li>
        ))}
        {rest > 0 ? (
          <li className="text-muted-foreground bg-muted flex h-6 min-w-6 items-center justify-center px-1 text-xs">
            +{rest}
            {past ? "…" : ""}
            <span className="sr-only"> more</span>
          </li>
        ) : null}
      </ul>
    </div>
  );
};

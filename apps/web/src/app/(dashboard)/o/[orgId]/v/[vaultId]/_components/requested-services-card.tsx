"use client";

import { Button } from "@onecli/ui/components/button";
import { appById, useApps } from "@/hooks/use-apps";
import { useClearRequestedServices } from "@/hooks/use-requested-services";
import { refusalText } from "@/lib/api/v2-client";
import type { RequestedService } from "@/lib/api/v2-requested-services";
import type { AddServiceStart } from "@/lib/screens/add-service/add-service-words";
import { addStartOf } from "@/lib/screens/add-service/add-start";
import { AskedService } from "@/lib/screens/services/asked-service";

export interface RequestedServicesCardProps {
  vaultId: string;
  /** What the agent asked for and the vault lacks. Never empty. */
  services: readonly RequestedService[];
  /** Opens Add service on one of them, from the button pressed. */
  onAdd: (from: HTMLElement, start: AddServiceStart) => void;
}

/**
 * What the person's agent asked for when they approved it, and the vault
 * does not have yet. Each one opens Add service on that app, or with that
 * host filled in, the way a short link's `?add=` does. A name that reads as
 * neither is listed with no button. Asking connects nothing: a service is
 * there only once the person adds it. "Not now" empties the list.
 */
export const RequestedServicesCard = ({
  vaultId,
  services,
  onAdd,
}: RequestedServicesCardProps) => {
  const apps = useApps({
    enabled: services.some((service) => service.kind === "app"),
  });
  const clear = useClearRequestedServices(vaultId);
  return (
    <section
      aria-labelledby="requested-services-card"
      className="bg-card flex flex-col rounded-lg border"
    >
      <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id="requested-services-card" className="text-sm font-medium">
            Your agent asked for
          </h2>
          <p className="text-muted-foreground text-sm">
            Add what you want it to use. Nothing is connected until you do.
          </p>
        </div>
        <Button
          variant="outline"
          className="shrink-0 max-sm:h-11"
          loading={clear.isPending}
          onClick={() => clear.mutate()}
        >
          {clear.isPending ? "Clearing…" : "Not now"}
        </Button>
      </div>
      {clear.isError ? (
        <p role="alert" className="text-destructive px-4 pb-3 text-sm">
          {refusalText(clear.error)}
        </p>
      ) : null}
      <ul className="divide-y border-t">
        {services.map((service) => {
          const start = addStartOf(service.name);
          return (
            <li
              key={`${service.kind}:${service.name}`}
              className="flex min-w-0 items-center justify-between gap-3 px-4 py-2.5"
            >
              <AskedService service={service} apps={apps.data} />
              {start ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0 max-sm:h-9"
                  aria-label={`Add ${appById(apps.data, service.name)?.name ?? service.name}`}
                  onClick={(event) => onAdd(event.currentTarget, start)}
                >
                  Add
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
};

"use client";

import Link from "next/link";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { appById } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { InPlaceLink } from "@/lib/components/in-place-link";
import { TOOLTIP_REST_MS } from "@/lib/components/tooltip-rest";
import { LLM_PROVIDERS } from "@/lib/screens/add-service/add-service-words";
import { ServiceTile } from "@/lib/screens/services/service-tile";
import { KIND_WORDS, withProvider } from "@/lib/screens/services/service-words";
import { serviceCountLabel } from "./session-words";

type SessionService = AgentSessionSummary["services"][number];

export interface SessionServiceIconsProps {
  services: readonly SessionService[];
  /** The catalogue, for an app's mark. Unset while it loads: a key stands
   *  in. */
  apps: readonly App[] | undefined;
  /** Where the icons open the session: on its Services tab. */
  href: string;
  /** `href` is this page with the session's panel over it: it opens in
   *  place. */
  inPlace?: boolean;
}

/** Every service has its icon up to this many. Past it, the last place
 *  counts the rest. */
const MOST_ICONS = 4;

/**
 * Whose a service is: its app (Gmail) or its LLM provider (Anthropic). Its
 * kind in words for a plain API key, and
 * for one the catalogue does not list (yet).
 */
const providerOf = (
  service: Pick<SessionService, "kind" | "app">,
  apps: readonly App[] | undefined,
): string => {
  const known =
    service.kind === "app"
      ? appById(apps, service.app)
      : service.kind === "llm_key"
        ? LLM_PROVIDERS.find((provider) => provider.id === service.app)
        : null;
  return known?.name ?? KIND_WORDS[service.kind];
};

/** A service on hover and for a screen reader: "Gmail: ada@example.com". */
export const serviceLabel = (
  service: Pick<SessionService, "kind" | "app" | "name">,
  apps: readonly App[] | undefined,
): string => withProvider(providerOf(service, apps), service.name);

/**
 * What a session may use, in its row: an icon for each service, named on
 * hover with its provider, and a count of the rest where there are many. A
 * screen reader is told how many and the same names, in words. The icons
 * are one link to the session's Services tab, which the keyboard reaches
 * as the pointer does.
 */
export const SessionServiceIcons = ({
  services,
  apps,
  href,
  inPlace = false,
}: SessionServiceIconsProps) => {
  if (services.length === 0)
    return <span className="text-muted-foreground">No services</span>;
  const shown =
    services.length > MOST_ICONS ? services.slice(0, MOST_ICONS - 1) : services;
  const rest = services.slice(shown.length);
  const ServicesLink = inPlace ? InPlaceLink : Link;
  return (
    <ServicesLink
      href={href}
      className="focus-visible:ring-ring inline-flex items-center gap-1 rounded-sm outline-none focus-visible:ring-2"
    >
      <span className="sr-only">
        {serviceCountLabel(services.length)}:{" "}
        {services.map((service) => serviceLabel(service, apps)).join(", ")}
      </span>
      {shown.map((service) => (
        <Tooltip key={service.id} delayDuration={TOOLTIP_REST_MS}>
          <TooltipTrigger asChild>
            <span aria-hidden="true" className="flex">
              <ServiceTile
                size="sm"
                service={{ kind: service.kind, app: service.app }}
                app={
                  service.kind === "app" && service.app
                    ? appById(apps, service.app)
                    : null
                }
              />
            </span>
          </TooltipTrigger>
          <TooltipContent>{serviceLabel(service, apps)}</TooltipContent>
        </Tooltip>
      ))}
      {rest.length > 0 ? (
        <Tooltip delayDuration={TOOLTIP_REST_MS}>
          <TooltipTrigger asChild>
            <span
              aria-hidden="true"
              className="text-muted-foreground bg-muted flex h-6 min-w-6 items-center justify-center rounded-md px-1 text-xs"
            >
              +{rest.length}
            </span>
          </TooltipTrigger>
          <TooltipContent>
            <ul>
              {rest.map((service) => (
                <li key={service.id}>{serviceLabel(service, apps)}</li>
              ))}
            </ul>
          </TooltipContent>
        </Tooltip>
      ) : null}
    </ServicesLink>
  );
};

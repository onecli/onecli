import Link from "next/link";
import { cn } from "@onecli/ui/lib/utils";
import { appById } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import type { Service } from "@/lib/api/v2-services";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { ServiceTags } from "./service-tags";
import { ServiceTile } from "./service-tile";
import { KIND_WORDS } from "./service-words";

export interface ServiceNameProps {
  service: Pick<Service, "kind" | "app" | "name" | "state">;
  /** The catalogue, for an app's mark. Left out, or while it loads, an
   *  app shows a key. */
  apps?: readonly App[];
  /** The service's page. Left out, the name is not a link. */
  href?: string;
  /** More tags after the service's own, on the name's line. */
  children?: React.ReactNode;
}

/**
 * A service in a list's row: its tile, its name with its tags, and on the
 * line under, its app's name (an app) or its kind. The tile gives way on a
 * phone, where the name needs the room more.
 */
export const ServiceName = ({
  service,
  apps,
  href,
  children,
}: ServiceNameProps) => {
  const app = service.kind === "app" ? appById(apps, service.app) : null;
  return (
    <div className="flex min-w-0 items-center gap-3">
      <ServiceTile
        service={service}
        app={app}
        className="hidden size-8 rounded-md sm:flex"
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {href ? (
            <Link
              href={href}
              className={cn(
                TEXT_LINK_CLASS,
                "min-w-0 truncate text-sm font-medium",
              )}
              title={service.name}
            >
              {service.name}
            </Link>
          ) : (
            <span
              className="min-w-0 truncate text-sm font-medium"
              title={service.name}
            >
              {service.name}
            </span>
          )}
          <ServiceTags service={service} hideKind />
          {children}
        </div>
        <span className="text-muted-foreground text-xs">
          {app?.name ?? KIND_WORDS[service.kind]}
        </span>
      </div>
    </div>
  );
};

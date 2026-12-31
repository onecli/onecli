import { appById } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import type { Service } from "@/lib/api/v2-services";
import { RowName } from "@/lib/components/row-name";
import { ServiceTags } from "./service-tags";
import { SourceMark } from "./source-mark";
import { ServiceTile } from "./service-tile";
import { KIND_WORDS } from "./service-words";

export interface ServiceNameProps {
  service: Pick<Service, "kind" | "app" | "name" | "state"> &
    Partial<Pick<Service, "source">>;
  /** The catalogue, for an app's mark. Left out, or while it loads, an
   *  app shows a key. */
  apps?: readonly App[];
  /** Where the service opens. Left out, the name is not a link. */
  href?: string;
  /** `href` is the page on screen with the service's panel over it: a
   *  click opens it in place. Left out, `href` is another page. */
  inPlace?: boolean;
  /** More tags after the service's own, on the name's line. */
  children?: React.ReactNode;
}

/**
 * A service in a list's row (`RowName`): its tile, its name with its
 * tags, and on the line under, its app's name (an app) or its kind, with
 * the mark of the secret manager a key reads its value from.
 */
export const ServiceName = ({
  service,
  apps,
  href,
  inPlace = false,
  children,
}: ServiceNameProps) => {
  const app = service.kind === "app" ? appById(apps, service.app) : null;
  return (
    <RowName
      name={service.name}
      href={href}
      inPlace={inPlace}
      tile={
        <ServiceTile
          service={service}
          app={app}
          className="hidden size-8 rounded-md sm:flex"
        />
      }
      tags={
        <>
          <ServiceTags service={service} hideKind />
          {children}
        </>
      }
    >
      <span className="text-muted-foreground inline-flex items-center gap-1.5 text-xs">
        {app?.name ?? KIND_WORDS[service.kind]}
        {service.source ? <SourceMark source={service.source} /> : null}
      </span>
    </RowName>
  );
};

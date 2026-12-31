import type { App } from "@/lib/api/v2-apps";
import { ServiceChip, type ChipService } from "./service-chip";

/** How many chips show before the rest are counted. */
const MOST_CHIPS = 4;

export interface ServiceChipsProps {
  services: readonly ChipService[];
  /** The catalogue, for an app's mark and name. */
  apps: readonly App[] | undefined;
}

/** What a session gets, as a row of chips: the first few, then "+3". */
export const ServiceChips = ({ services, apps }: ServiceChipsProps) => {
  const shown = services.slice(0, MOST_CHIPS);
  const rest = services.length - shown.length;
  return (
    <>
      {shown.map((service) => (
        <ServiceChip key={service.id} service={service} apps={apps} />
      ))}
      {rest > 0 ? (
        <span className="text-muted-foreground text-xs">+{rest}</span>
      ) : null}
    </>
  );
};

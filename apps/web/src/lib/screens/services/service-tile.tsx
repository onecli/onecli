import { KeyRound } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import type { App } from "@/lib/api/v2-apps";
import type { Service } from "@/lib/api/v2-services";
import { AppIcon } from "@/lib/screens/add-service/app-icon";
import { LLM_PROVIDERS } from "@/lib/screens/add-service/add-service-words";

export interface ServiceTileProps {
  service: Pick<Service, "kind" | "app">;
  /** The app from the catalogue, for an app service. Null while unknown. */
  app?: Pick<App, "icon" | "darkIcon"> | null;
  className?: string;
}

const TILE = "size-10 rounded-lg";

/**
 * A service's square: an app's or a provider's mark, or a key for an API
 * key and for an app whose mark is not known (yet). The name stands beside
 * it, so the tile says nothing to a screen reader.
 */
export const ServiceTile = ({
  service,
  app = null,
  className,
}: ServiceTileProps) => {
  const provider =
    service.kind === "llm_key"
      ? (LLM_PROVIDERS.find((p) => p.id === service.app) ?? null)
      : null;
  const mark = app ?? provider;
  if (mark)
    return (
      <AppIcon
        icon={mark.icon}
        darkIcon={mark.darkIcon}
        size={20}
        className={cn(TILE, className)}
      />
    );
  return (
    <span
      aria-hidden="true"
      className={cn(
        "bg-background text-brand-ink flex shrink-0 items-center justify-center border",
        TILE,
        className,
      )}
    >
      <KeyRound className="size-5" />
    </span>
  );
};

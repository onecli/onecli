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
  /** `sm`: the small square of a row of icons (a session's services, a
   *  request's service), with a mark that keeps a margin inside it. */
  size?: "md" | "sm";
  className?: string;
}

/** Each size's square, the mark inside it, and a glyph's size in its
 *  place (the key here, Activity's globe for a request that used none). */
export const SERVICE_TILE_SIZES = {
  md: { tile: "size-10 rounded-lg", mark: 20, glyph: "size-5" },
  sm: { tile: "size-6 rounded-md", mark: 14, glyph: "size-3.5" },
  // Beside a small host, in a narrow log (a session's panel).
  xs: { tile: "size-5 rounded-sm", mark: 12, glyph: "size-3" },
} as const;

/**
 * A service's mark: its app's, or its LLM provider's. Null for a plain
 * API key, and for an app whose mark is not known (yet): a key stands in.
 */
export const serviceMark = (
  service: { kind: string; app: string | null },
  app: Pick<App, "icon" | "darkIcon"> | null,
): Pick<App, "icon" | "darkIcon"> | null =>
  app ??
  (service.kind === "llm_key"
    ? (LLM_PROVIDERS.find((p) => p.id === service.app) ?? null)
    : null);

/**
 * A service's square: an app's or a provider's mark, or a key for an API
 * key and for an app whose mark is not known (yet). The name stands beside
 * it, so the tile says nothing to a screen reader.
 */
export const ServiceTile = ({
  service,
  app = null,
  size = "md",
  className,
}: ServiceTileProps) => {
  const { tile, mark: markSize, glyph } = SERVICE_TILE_SIZES[size];
  const mark = serviceMark(service, app);
  if (mark)
    return (
      <AppIcon
        icon={mark.icon}
        darkIcon={mark.darkIcon}
        size={markSize}
        className={cn(tile, className)}
      />
    );
  return (
    <span
      aria-hidden="true"
      className={cn(
        "bg-background text-brand-ink flex shrink-0 items-center justify-center border",
        tile,
        className,
      )}
    >
      <KeyRound className={glyph} />
    </span>
  );
};

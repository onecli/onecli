"use client";

import { Globe, KeyRound } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { cn } from "@onecli/ui/lib/utils";
import type { ActivityRow } from "@/lib/api/v2-activity";
import { AppMark } from "@/lib/components/app-mark";
import { TOOLTIP_REST_MS } from "@/lib/components/tooltip-rest";
import { SERVICE_TILE_SIZES } from "@/lib/screens/services/service-tile";
import { withProvider } from "@/lib/screens/services/service-words";
import type { ProviderWords } from "./activity-words";

export interface ActivityServiceMarkProps {
  row: Pick<ActivityRow, "services">;
  /** The app or LLM provider the request went to, or the bare host. */
  provider: ProviderWords;
  /** `xs` beside a small host, in a narrow log. */
  size?: "sm" | "xs";
}

/**
 * A request's service on hover, as a session's row says it: "Gmail:
 * ada@example.com". A key of no known provider is its own name, and a
 * request that used no service is the host it went to.
 */
export const activityServiceLabel = (
  { services }: Pick<ActivityRow, "services">,
  provider: ProviderWords,
): string => {
  const names = services.map((service) => service.name).join(", ");
  if (!names) return provider.name;
  if (!provider.icon) return names;
  return withProvider(provider.name, names);
};

/**
 * The service a request used, beside its endpoint, in place of a
 * Provider column: the app's or the provider's mark, a key for a plain
 * API key, a globe for a request that used none. Named on hover, and in
 * words for a screen reader.
 */
export const ActivityServiceMark = ({
  row,
  provider,
  size = "sm",
}: ActivityServiceMarkProps) => {
  const label = activityServiceLabel(row, provider);
  const { tile, mark, glyph } = SERVICE_TILE_SIZES[size];
  return (
    <Tooltip delayDuration={TOOLTIP_REST_MS}>
      <TooltipTrigger asChild>
        <span
          className={cn(
            "bg-background text-brand-ink flex shrink-0 items-center justify-center border",
            tile,
          )}
        >
          {provider.icon ? (
            <AppMark
              icon={provider.icon}
              darkIcon={provider.darkIcon}
              size={mark}
            />
          ) : row.services.length > 0 ? (
            <KeyRound className={glyph} aria-hidden="true" />
          ) : (
            <Globe
              className={cn("text-muted-foreground", glyph)}
              aria-hidden="true"
            />
          )}
          <span className="sr-only">{label}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
};

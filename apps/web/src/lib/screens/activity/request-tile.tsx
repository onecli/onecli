import { Globe } from "lucide-react";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { AppIcon } from "@/lib/screens/add-service/app-icon";
import type { ProviderWords } from "./activity-words";

export interface RequestTileProps {
  /** The app or LLM provider the request goes to, or its bare host. Null:
   *  the apps are still being read, and a box holds the mark's place. */
  provider: ProviderWords | null;
  /** `lg`: the approve page's card. `md`: a row of the bell's list. */
  size: "md" | "lg";
}

const SIZES = {
  md: { tile: "size-8", mark: 18, glyph: "size-4" },
  lg: { tile: "size-11", mark: 24, glyph: "size-5" },
} as const;

/**
 * Where a waiting request goes, as a picture: the app's or the provider's
 * mark, a globe for a host this build knows no app for. The words beside
 * it say what the request does, so its name is said to a screen reader and
 * on hover.
 */
export const RequestTile = ({ provider, size }: RequestTileProps) => {
  const { tile, mark, glyph } = SIZES[size];
  if (provider === null)
    return <Skeleton className={cn("shrink-0", tile)} aria-hidden="true" />;
  return (
    <span role="img" aria-label={provider.name} title={provider.name}>
      {provider.icon ? (
        <AppIcon
          icon={provider.icon}
          darkIcon={provider.darkIcon}
          size={mark}
          className={tile}
        />
      ) : (
        <span
          className={cn(
            "bg-background text-muted-foreground flex shrink-0 items-center justify-center border",
            tile,
          )}
        >
          <Globe className={glyph} aria-hidden="true" />
        </span>
      )}
    </span>
  );
};

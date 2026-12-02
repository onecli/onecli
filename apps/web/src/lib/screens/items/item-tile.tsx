import { KeyRound } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import type { App } from "@/lib/api/v2-apps";
import type { Item } from "@/lib/api/v2-items";
import { AppIcon } from "@/lib/screens/add-item/app-icon";
import { LLM_PROVIDERS } from "@/lib/screens/add-item/add-item-words";

export interface ItemTileProps {
  item: Pick<Item, "kind" | "service">;
  /** The app from the catalogue, for an app item. Null while unknown. */
  app?: Pick<App, "icon" | "darkIcon"> | null;
  className?: string;
}

const TILE = "size-10 rounded-lg";

/**
 * An item's square: an app's or a provider's mark, or a key for an API
 * key and for an app whose mark is not known (yet). The name stands beside
 * it, so the tile says nothing to a screen reader.
 */
export const ItemTile = ({ item, app = null, className }: ItemTileProps) => {
  const provider =
    item.kind === "llm_key"
      ? (LLM_PROVIDERS.find((p) => p.id === item.service) ?? null)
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

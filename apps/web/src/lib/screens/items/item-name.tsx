import Link from "next/link";
import { cn } from "@onecli/ui/lib/utils";
import { appById } from "@/hooks/use-apps";
import type { App } from "@/lib/api/v2-apps";
import type { Item } from "@/lib/api/v2-items";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { ItemTags } from "./item-tags";
import { ItemTile } from "./item-tile";
import { KIND_WORDS } from "./item-words";

export interface ItemNameProps {
  item: Pick<Item, "kind" | "service" | "name" | "state">;
  /** The catalogue, for an app's mark. Left out, or while it loads, an
   *  app shows a key. */
  apps?: readonly App[];
  /** The item's page. Left out, the name is not a link. */
  href?: string;
  /** More tags after the item's own, on the name's line. */
  children?: React.ReactNode;
}

/**
 * An item in a list's row: its tile, its name with its tags, and on the
 * line under, its app's name (an app) or its kind. The tile gives way on a
 * phone, where the name needs the room more.
 */
export const ItemName = ({ item, apps, href, children }: ItemNameProps) => {
  const app = item.kind === "app" ? appById(apps, item.service) : null;
  return (
    <div className="flex min-w-0 items-center gap-3">
      <ItemTile
        item={item}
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
              title={item.name}
            >
              {item.name}
            </Link>
          ) : (
            <span
              className="min-w-0 truncate text-sm font-medium"
              title={item.name}
            >
              {item.name}
            </span>
          )}
          <ItemTags item={item} hideKind />
          {children}
        </div>
        <span className="text-muted-foreground text-xs">
          {app?.name ?? KIND_WORDS[item.kind]}
        </span>
      </div>
    </div>
  );
};

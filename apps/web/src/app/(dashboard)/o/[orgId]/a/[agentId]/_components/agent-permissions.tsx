"use client";

import { useMemo } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import { useApps } from "@/hooks/use-apps";
import { useVaultItems } from "@/hooks/use-items";
import { itemPath, vaultPath } from "@/lib/navigation";
import { ItemName } from "@/lib/screens/items/item-name";
import { sortedItems } from "@/lib/screens/items/item-words";
import { PermissionSummary } from "@/lib/screens/items/permission-summary";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import {
  AgentPermissionsSkeleton,
  PERMISSION_ROW_GRID,
} from "./agent-permissions-skeleton";

export interface AgentPermissionsProps {
  orgId: string;
  vaultId: string;
}

/**
 * What this agent may use: every item of its vault, in the vault's order
 * and drawn as there (an app's mark and name, "Sign in again" when it
 * needs it), with what agents may do with it. Read only, from the vault's
 * items: a change is made on the item, and applies to every agent on the
 * vault. With an app on the list, the rows wait for the apps catalogue,
 * so an app never shows a key before its mark. Shows the vault's first
 * page of items (the API's largest), then a link to the vault for more.
 */
export const AgentPermissions = ({ orgId, vaultId }: AgentPermissionsProps) => {
  const items = useVaultItems(vaultId, null);
  const page = items.data?.data;
  const rows = useMemo(() => (page ? sortedItems(page) : undefined), [page]);
  const hasApp = rows?.some((item) => item.kind === "app") ?? false;
  const apps = useApps({ enabled: hasApp });

  if (items.isError)
    return (
      <ScreenError
        title="Could not load what this agent may use"
        requestId={requestIdOf(items.error)}
        onRetry={() => void items.refetch()}
        retrying={items.isFetching}
      />
    );

  // A failed catalogue read is not pending: the rows show, with a key.
  if (rows === undefined || (hasApp && apps.isPending))
    return (
      <div aria-busy="true">
        <AgentPermissionsSkeleton />
        <span className="sr-only">Loading what this agent may use</span>
      </div>
    );

  if (rows.length === 0)
    return (
      <div className="bg-card flex flex-col items-center gap-3 rounded-lg border px-4 py-10 text-center">
        <p className="text-sm font-medium">This agent has nothing to use yet</p>
        <p className="text-muted-foreground text-sm">
          Add keys and apps to its vault, and this agent can use them.
        </p>
        <Button asChild variant="outline" size="sm">
          <Link href={vaultPath(orgId, vaultId, "items")}>
            Add items to the vault
          </Link>
        </Button>
      </div>
    );

  return (
    <div className="flex flex-col gap-3">
      <ul
        aria-label="What this agent may use"
        className="bg-card divide-border-soft divide-y rounded-lg border"
      >
        {rows.map((item) => (
          <li key={item.id}>
            <Link
              href={itemPath(orgId, item.id)}
              className={cn(
                PERMISSION_ROW_GRID,
                "hover:bg-muted/50 focus-visible:ring-ring outline-none focus-visible:ring-2 focus-visible:ring-inset",
              )}
            >
              <ItemName item={item} apps={apps.data} />
              <span className="hidden sm:block">
                <PermissionSummary summary={item.permissionSummary} />
              </span>
              <span className="text-primary flex items-center gap-1 text-sm font-medium">
                Manage
                <ChevronRight
                  className="text-muted-foreground size-4"
                  aria-hidden="true"
                />
              </span>
            </Link>
          </li>
        ))}
      </ul>
      <p className="text-muted-foreground text-right text-xs">
        Changes apply to every agent on this vault on its next request
        {items.data?.nextCursor ? (
          <>
            {" · "}
            <Link
              href={vaultPath(orgId, vaultId, "items")}
              className="text-foreground underline-offset-4 hover:underline"
            >
              See every item in the vault
            </Link>
          </>
        ) : null}
      </p>
    </div>
  );
};

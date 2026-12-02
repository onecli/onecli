"use client";

import Link from "next/link";
import { ChevronRight, KeyRound, Plug, Sparkles } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useVaultItems } from "@/hooks/use-items";
import type { Item } from "@/lib/api/v2-items";
import { itemPath, vaultPath } from "@/lib/navigation";
import { KIND_WORDS } from "@/lib/screens/items/item-words";
import { PermissionSummary } from "@/lib/screens/items/permission-summary";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";

export interface AgentPermissionsProps {
  orgId: string;
  vaultId: string;
}

const KIND_ICON = {
  app: Plug,
  api_key: KeyRound,
  llm_key: Sparkles,
} as const satisfies Record<Item["kind"], typeof Plug>;

const SKELETON_ROWS = [0, 1, 2];

/**
 * What this agent may use: every item of its vault, with what agents may
 * do with it. Read only, from the vault's items: a change is made on the
 * item, and applies to every agent on the vault. Shows the vault's first
 * page of items (the API's largest), then a link to the vault for more.
 */
export const AgentPermissions = ({ orgId, vaultId }: AgentPermissionsProps) => {
  const items = useVaultItems(vaultId, null);

  if (items.isError)
    return (
      <ScreenError
        title="Could not load what this agent may use"
        requestId={requestIdOf(items.error)}
        onRetry={() => void items.refetch()}
        retrying={items.isFetching}
      />
    );

  const rows = items.data?.data;
  if (rows?.length === 0)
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
        aria-busy={rows === undefined}
        className="bg-card divide-border-soft divide-y rounded-lg border"
      >
        {rows === undefined
          ? SKELETON_ROWS.map((row) => (
              <li key={row} className="px-4 py-3">
                <Skeleton className="h-6 w-full" />
              </li>
            ))
          : rows.map((item) => {
              const Icon = KIND_ICON[item.kind];
              return (
                <li key={item.id}>
                  <Link
                    href={itemPath(orgId, item.id)}
                    className="hover:bg-muted/50 focus-visible:ring-ring grid grid-cols-[auto_1fr_auto] items-center gap-3 px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-inset sm:grid-cols-[auto_1fr_auto_auto]"
                  >
                    <span
                      className="bg-background flex size-7 items-center justify-center rounded-md border"
                      aria-hidden="true"
                    >
                      <Icon className="size-4" />
                    </span>
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                      <span
                        className="truncate text-sm font-medium"
                        title={item.name}
                      >
                        {item.name}
                      </span>
                      <span className="text-muted-foreground text-xs">
                        {KIND_WORDS[item.kind]}
                      </span>
                    </span>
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
              );
            })}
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

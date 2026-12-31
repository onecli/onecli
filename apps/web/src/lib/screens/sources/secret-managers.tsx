"use client";

import { PageHeader } from "@dashboard/page-header";
import { useSources } from "@/hooks/use-sources";
import type { Vault } from "@/lib/api/v2-vaults";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { SourceListSkeleton } from "./source-list-skeleton";
import { SOURCE_PROVIDERS } from "./source-providers";
import { SourceRow } from "./source-row";
import { SECRET_MANAGERS_TITLE } from "./source-words";

export interface SecretManagersProps {
  orgId: string;
  vault: Pick<Vault, "id" | "canManage">;
}

/**
 * A vault's Secret managers: every one this build knows, connected or
 * not, each with what to do next. Only a person who manages the vault may
 * connect or disconnect one. Everyone who can use it sees how they stand.
 */
export const SecretManagers = ({ orgId, vault }: SecretManagersProps) => {
  const sources = useSources(vault.id);
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={SECRET_MANAGERS_TITLE} about="secret-managers" />
      {sources.isPending ? (
        <SourceListSkeleton />
      ) : sources.isError ? (
        <ScreenError
          title="Could not load this vault's secret managers"
          requestId={requestIdOf(sources.error)}
          onRetry={() => void sources.refetch()}
          retrying={sources.isFetching}
        />
      ) : (
        <div className="flex flex-col gap-3">
          <ul className="bg-card divide-y border">
            {SOURCE_PROVIDERS.map((provider) => (
              <SourceRow
                key={provider}
                orgId={orgId}
                vaultId={vault.id}
                provider={provider}
                source={
                  sources.data.find((row) => row.provider === provider) ?? null
                }
                canManage={vault.canManage}
              />
            ))}
          </ul>
          {vault.canManage ? null : (
            <p className="text-muted-foreground text-sm">
              Only people who manage this vault can connect or disconnect.
            </p>
          )}
        </div>
      )}
    </div>
  );
};

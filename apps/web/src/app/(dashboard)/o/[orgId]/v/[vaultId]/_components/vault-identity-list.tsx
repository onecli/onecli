"use client";

import { useState } from "react";
import { IdCard, Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@onecli/ui/components/empty";
import { useVaultIdentities } from "@/hooks/use-identities";
import { IDENTITIES_PAGE_SIZE } from "@/lib/api/v2-identities";
import { DeadPage } from "@/lib/screens/dead-page";
import { IdentitiesTable } from "@/lib/screens/identities/identities-table";
import { isDeadCursor, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { TrailPager } from "@/lib/screens/trail-pager";

export interface VaultIdentityListProps {
  orgId: string;
  vaultId: string;
  /** `?cursor=`: the page of the list, or null for the first. */
  cursor: string | null;
  /** The URL of this list at another page. */
  hrefOf: (cursor: string | null) => string;
  /** Whether the empty list offers New identity. */
  canManage: boolean;
  onNewIdentity: () => void;
}

/**
 * The identities that belong to a vault, newest first, a page at a time.
 * The page is in the URL, so a reload and a shared link show the same
 * rows.
 */
export const VaultIdentityList = ({
  orgId,
  vaultId,
  cursor,
  hrefOf,
  canManage,
  onNewIdentity,
}: VaultIdentityListProps) => {
  const identities = useVaultIdentities(vaultId, cursor);
  // The rows are judged against the time the list was opened.
  const [now] = useState(() => Date.now());
  const rows = identities.data?.data;
  // A cursor the API no longer takes (400) is a dead link, not a failure.
  const deadLink = isDeadCursor(cursor, identities.error);

  if (identities.isError && !deadLink)
    return (
      <ScreenError
        title="Could not load this vault's identities"
        requestId={requestIdOf(identities.error)}
        onRetry={() => void identities.refetch()}
        retrying={identities.isFetching}
      />
    );

  if (deadLink || (rows?.length === 0 && cursor !== null))
    return <DeadPage firstHref={hrefOf(null)} />;

  if (rows?.length === 0)
    return (
      <Empty className="bg-card rounded-lg border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <IdCard aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle>No identities yet</EmptyTitle>
          <EmptyDescription>
            {canManage
              ? "Make one for whatever starts agent sessions with nobody at the keyboard. It holds an auth key, not a person's API key."
              : "Whoever manages this vault can make one for a CI job, a server or a sandbox."}
          </EmptyDescription>
        </EmptyHeader>
        {canManage ? (
          <EmptyContent>
            <Button variant="brand" onClick={onNewIdentity}>
              <Plus aria-hidden="true" />
              New identity
            </Button>
          </EmptyContent>
        ) : null}
      </Empty>
    );

  return (
    <div className="flex flex-col gap-4">
      <IdentitiesTable
        orgId={orgId}
        vaultId={vaultId}
        identities={rows}
        stale={identities.isPlaceholderData}
        now={now}
      />
      {rows ? (
        <TrailPager
          noun="identities"
          listKey={vaultId}
          pageSize={IDENTITIES_PAGE_SIZE}
          cursor={cursor}
          rows={rows.length}
          nextCursor={identities.data?.nextCursor ?? null}
          stale={identities.isPlaceholderData}
          hrefOf={hrefOf}
        />
      ) : null}
    </div>
  );
};

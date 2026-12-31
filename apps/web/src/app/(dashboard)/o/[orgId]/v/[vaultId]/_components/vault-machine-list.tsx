"use client";

import { useState } from "react";
import { Cpu, Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@onecli/ui/components/empty";
import { useVaultMachines } from "@/hooks/use-machines";
import { MACHINES_PAGE_SIZE } from "@/lib/api/v2-machines";
import { DeadPage } from "@/lib/screens/dead-page";
import { MachinesTable } from "@/lib/screens/machines/machines-table";
import { isDeadCursor, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { TrailPager } from "@/lib/screens/trail-pager";

export interface VaultMachineListProps {
  orgId: string;
  vaultId: string;
  /** `?cursor=`: the page of the list, or null for the first. */
  cursor: string | null;
  /** The URL of this list at another page. */
  hrefOf: (cursor: string | null) => string;
  /** Whether the empty list offers New machine. */
  canManage: boolean;
  onNewMachine: () => void;
}

/**
 * The machine identities that belong to a vault, newest first, a page at
 * a time. The page is in the URL, so a reload and a shared link show the
 * same rows.
 */
export const VaultMachineList = ({
  orgId,
  vaultId,
  cursor,
  hrefOf,
  canManage,
  onNewMachine,
}: VaultMachineListProps) => {
  const machines = useVaultMachines(vaultId, cursor);
  // The rows are judged against the time the list was opened.
  const [now] = useState(() => Date.now());
  const rows = machines.data?.data;
  // A cursor the API no longer takes (400) is a dead link, not a failure.
  const deadLink = isDeadCursor(cursor, machines.error);

  if (machines.isError && !deadLink)
    return (
      <ScreenError
        title="Could not load this vault's machines"
        requestId={requestIdOf(machines.error)}
        onRetry={() => void machines.refetch()}
        retrying={machines.isFetching}
      />
    );

  if (deadLink || (rows?.length === 0 && cursor !== null))
    return <DeadPage firstHref={hrefOf(null)} />;

  if (rows?.length === 0)
    return (
      <Empty className="bg-card rounded-lg border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Cpu aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle>No machines yet</EmptyTitle>
          <EmptyDescription>
            {canManage
              ? "Make one for whatever starts agent sessions with nobody at the keyboard. It holds an auth key, not a person's API key."
              : "Whoever manages this vault can make one for a CI job, a server or a sandbox."}
          </EmptyDescription>
        </EmptyHeader>
        {canManage ? (
          <EmptyContent>
            <Button variant="brand" onClick={onNewMachine}>
              <Plus aria-hidden="true" />
              New machine
            </Button>
          </EmptyContent>
        ) : null}
      </Empty>
    );

  return (
    <div className="flex flex-col gap-4">
      <MachinesTable
        orgId={orgId}
        vaultId={vaultId}
        machines={rows}
        stale={machines.isPlaceholderData}
        now={now}
      />
      {rows ? (
        <TrailPager
          noun="machines"
          listKey={vaultId}
          pageSize={MACHINES_PAGE_SIZE}
          cursor={cursor}
          rows={rows.length}
          nextCursor={machines.data?.nextCursor ?? null}
          stale={machines.isPlaceholderData}
          hrefOf={hrefOf}
        />
      ) : null}
    </div>
  );
};

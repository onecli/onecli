"use client";

import { useState } from "react";
import { cn } from "@onecli/ui/lib/utils";
import { keepPlaces, useStillRows } from "@/hooks/use-still-rows";
import { useDecideV2Approval } from "@/hooks/use-v2-approvals";
import { useVaultNames } from "@/hooks/use-v2-activity";
import type { V2Approval } from "@/lib/api/v2-approvals";
import { namesTwoSessionsShare, shortId } from "./activity-words";
import { WaitingRequestCard } from "./waiting-request-card";

export interface WaitingRequestListProps {
  approvals: V2Approval[];
  /** Which list this is: its filters. Another one is drawn as it is. */
  list: string;
  /** The list holds more than one vault's requests: each row says its
   *  vault's name. Otherwise no name is read. */
  namesVault: boolean;
  className?: string;
}

/**
 * The requests waiting on the person, in the waiting box and the bell. The
 * list changes by itself as agents ask and others answer. So while the
 * pointer is on it every row keeps its place, and new ones come last:
 * Approve never turns into another request's Approve under the pointer. A
 * row takes its shape from this list's width (`@container`). One answer is
 * sent at a time, from any row.
 *
 * The vaults' names are one read for all the rows, the one Activity's Vault
 * filter makes. Until it answers a row names no vault. A vault it does not
 * hold (past its one page, or the read failed) goes by the start of its id.
 */
export const WaitingRequestList = ({
  approvals,
  list,
  namesVault,
  className,
}: WaitingRequestListProps) => {
  const decide = useDecideV2Approval();
  const vaults = useVaultNames(namesVault);
  const vaultNameOf = (id: string): string | null =>
    vaults.isPending
      ? null
      : (vaults.data?.find((vault) => vault.id === id)?.name ??
        `Vault ${shortId(id)}`);
  const [pointedAt, setPointedAt] = useState(false);
  const rows = useStillRows(approvals, {
    list,
    still: pointedAt,
    keep: keepPlaces,
  });
  const shared = namesTwoSessionsShare(rows);
  return (
    <ul
      className={cn("divide-border-soft @container divide-y", className)}
      onPointerEnter={() => setPointedAt(true)}
      onPointerLeave={() => setPointedAt(false)}
    >
      {rows.map((approval) => (
        <WaitingRequestCard
          key={approval.id}
          approval={approval}
          over={!approvals.includes(approval)}
          decide={decide}
          vaultName={namesVault ? vaultNameOf(approval.vaultId) : null}
          sharesName={
            approval.sessionName !== null && shared.has(approval.sessionName)
          }
        />
      ))}
    </ul>
  );
};

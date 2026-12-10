"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useLocalStorage } from "@/hooks/use-local-storage";
import { useVault, useVaults } from "@/hooks/use-vaults";
import { SectionSkeleton } from "@/lib/dashboard/shell/section-skeleton";
import { lastVaultKey } from "@/lib/last-vault";
import { vaultPath, vaultsPath } from "@/lib/navigation";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";

export interface OrgHomeForwardProps {
  orgId: string;
}

/**
 * Where `/o/<orgId>` goes, or null while it is not known yet. The vault
 * the person last opened here, while the API still answers for it. Else
 * their first vault. With no vault at all, the list of vaults, which says
 * so and offers to make one.
 */
export const orgHomeTarget = (
  orgId: string,
  {
    last,
    lastAnswers,
    first,
  }: {
    /** The remembered vault's id, or null when none is remembered. */
    last: string | null;
    /** Whether the API answers for it. Undefined: not known yet. */
    lastAnswers: boolean | undefined;
    /** The person's first vault. Null: they have none. Undefined: not
     *  known yet. */
    first: string | null | undefined;
  },
): string | null => {
  if (last !== null && lastAnswers === undefined) return null;
  if (last !== null && lastAnswers) return vaultPath(orgId, last);
  if (first === undefined) return null;
  return first === null ? vaultsPath(orgId) : vaultPath(orgId, first);
};

/**
 * `/o/<orgId>`: forwards to a vault's Overview (`orgHomeTarget`). The
 * remembered vault is the browser's, so the choice is made here, not on
 * the server.
 */
export const OrgHomeForward = ({ orgId }: OrgHomeForwardProps) => {
  const router = useRouter();
  const [last] = useLocalStorage(lastVaultKey(orgId));
  const remembered = useVault(last ?? "", { enabled: last !== null });
  const vaults = useVaults("", null);

  const target = orgHomeTarget(orgId, {
    last,
    lastAnswers: remembered.isSuccess
      ? true
      : remembered.isError
        ? false
        : undefined,
    // The list decides only once it has answered: the browser's memory is
    // read by then, so a first render without it never picks for it.
    first: vaults.isSuccess ? (vaults.data.data[0]?.id ?? null) : undefined,
  });

  // A navigation is a side effect of the answer, not a fetch.
  useEffect(() => {
    if (target !== null && vaults.isSuccess) router.replace(target);
  }, [target, vaults.isSuccess, router]);

  if (vaults.isError && target === null) {
    return (
      <ScreenError
        title="Could not load your vaults"
        requestId={requestIdOf(vaults.error)}
        onRetry={() => void vaults.refetch()}
        retrying={vaults.isFetching}
      />
    );
  }
  return <SectionSkeleton label="Opening your vault" />;
};

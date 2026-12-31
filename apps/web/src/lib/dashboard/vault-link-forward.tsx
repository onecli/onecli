"use client";

import { useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useVaultLink } from "@/hooks/use-vault-link";
import { ConnectPending } from "@/lib/connect/connect-pending";
import { VaultLinkPick } from "@/lib/connect/vault-link-pick";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";

export interface VaultLinkForwardProps {
  vaultId: string;
}

/**
 * A short link (`/v/<vaultId>`), sent on to its page. In the browser, in
 * both editions, because that is where the person's session already
 * reaches `/v2`.
 *
 * It navigates only to the address the lookup built from ids the API
 * returned (`resolveVaultLink`). A connect whose vault the person cannot
 * find asks them to pick one. Anything else that is missing, in another
 * organization or failed shows the same not found.
 */
export const VaultLinkForward = ({ vaultId }: VaultLinkForwardProps) => {
  const router = useRouter();
  const { data, isPending } = useVaultLink(vaultId, useSearchParams());
  const href = data?.kind === "go" ? data.href : null;

  // A navigation is a side effect of the answer, not a fetch.
  useEffect(() => {
    if (href !== null) router.replace(href);
  }, [href, router]);

  if (isPending || href !== null)
    return <ConnectPending label="Opening the link" />;
  if (data?.kind === "pick") return <VaultLinkPick ask={data.ask} />;
  return <ScreenNotFound />;
};

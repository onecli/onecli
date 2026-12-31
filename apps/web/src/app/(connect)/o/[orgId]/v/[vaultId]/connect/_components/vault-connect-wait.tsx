"use client";

import { useSearchParams } from "next/navigation";
import { ConnectPending } from "@/lib/connect/connect-pending";
import { readVaultLink } from "@/lib/dashboard/vault-link";
import { AppLinkSkeleton } from "./app-link-skeleton";
import { HostKeySkeleton } from "./host-key-skeleton";

/**
 * A vault's connect before its page is there, by what the address says is
 * coming: a host's form, an app's card, or, for one more account, only the
 * wait for the app's sign-in. The page's own waits draw the same three.
 */
export const VaultConnectWait = () => {
  const ask = readVaultLink(useSearchParams());
  if (ask.kind === "add_host") return <HostKeySkeleton host={ask.host} />;
  if (ask.kind === "add_app" && !ask.another)
    return <AppLinkSkeleton session={ask.session !== null} />;
  return <ConnectPending label="Opening the connect" />;
};

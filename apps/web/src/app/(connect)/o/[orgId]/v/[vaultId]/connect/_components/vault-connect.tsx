"use client";

import { useSearchParams } from "next/navigation";
import { readVaultLink } from "@/lib/dashboard/vault-link";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { AppLinkConnect } from "./app-link-connect";
import { HostKeyConnect } from "./host-key-connect";

export interface VaultConnectProps {
  orgId: string;
  vaultId: string;
}

/** The link's ask, read as the short link reads it, and its connect. */
export const VaultConnect = ({ orgId, vaultId }: VaultConnectProps) => {
  const ask = readVaultLink(useSearchParams());
  if (ask.kind === "add_app")
    return (
      <AppLinkConnect
        orgId={orgId}
        vaultId={vaultId}
        appId={ask.app}
        another={ask.another}
        sessionId={ask.session}
      />
    );
  if (ask.kind === "add_host")
    return (
      <HostKeyConnect
        orgId={orgId}
        vaultId={vaultId}
        host={ask.host}
        sessionId={ask.session}
      />
    );
  return <ScreenNotFound />;
};

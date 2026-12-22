"use client";

import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@onecli/ui/components/button";
import type { MissingPermission } from "@onecli/api/apps/missing-permissions";
import { MissingPermissionsNotice } from "@/lib/components/missing-permissions-notice";
import { ConnectDone } from "@/lib/connect/connect-done";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { useLinkedVault } from "@/hooks/use-vault-link";

interface ConnectSuccessProps {
  appName: string;
  appIcon: string;
  provider: string;
  /** The freshly-CREATED connection. It rides the parent notification so the
   * dashboard can take exactly this account on: a vault's agent access, or
   * a shared service's vaults. Choosing happens there, in a full-width dialog,
   * not in this 520px popup. A reconnect or a re-added account never
   * carries it. */
  connectedId?: string;
  /** Requested permissions the user didn't grant. When set, the window stays
   * open so the user can read why and try again. */
  missingPermissions?: MissingPermission[];
  /** Re-run the consent screen for the same connection. */
  onRetry?: () => void;
  /** The vault the account was connected in. A tab no window opened (an
   * agent's link) ends on what was connected there, and stays. */
  vaultId?: string;
  /** The vault's organization, when the connect knows it: the done
   *  screen's link then opens the vault at once. */
  orgId?: string;
}

export const ConnectSuccess = ({
  appName,
  provider,
  connectedId,
  missingPermissions = [],
  onRetry,
  vaultId,
  orgId,
}: ConnectSuccessProps) => {
  const queryClient = useQueryClient();
  const queryKeys = useQueryKeys();
  const partial = missingPermissions.length > 0;
  const [countdown, setCountdown] = useState(3);
  // A tab the person opened (an agent's link) may not close itself: the
  // browser only lets a script close a window a script opened.
  const [stillOpen, setStillOpen] = useState(false);
  // No window opened this tab (an agent's link): it says where the app is
  // and stays, for the person to close.
  const [fullPage, setFullPage] = useState(false);
  const vault = useLinkedVault(fullPage ? vaultId : undefined);

  useEffect(() => {
    // Notify the parent window
    if (window.opener) {
      window.opener.postMessage(
        { type: "app-connected", provider, connectionId: connectedId },
        window.location.origin,
      );
    }

    // A partial grant keeps the window open: the user has something to fix.
    if (partial) return;

    if (!window.opener && vaultId) {
      setFullPage(true);
      // No window waits to refresh what this tab read before the connect
      // (the vault and its services, on an agent's link): refresh it here,
      // under the organization the link named. This page's address names
      // none.
      void queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.root(orgId),
      });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.v2.vaults.root(orgId),
      });
      return;
    }

    const interval = setInterval(() => {
      setCountdown((prev) => Math.max(prev - 1, 0));
    }, 1000);

    return () => clearInterval(interval);
  }, [provider, connectedId, partial, vaultId, orgId, queryClient, queryKeys]);

  // The countdown's end: close, and if the browser left the tab open, say
  // it can be closed.
  useEffect(() => {
    if (partial || fullPage || countdown > 0) return;
    window.close();
    const timeout = setTimeout(() => setStillOpen(true), 300);
    return () => clearTimeout(timeout);
  }, [countdown, partial, fullPage]);

  if (partial) {
    return (
      <div className="flex flex-col items-center gap-4 py-2">
        <p className="text-sm font-medium">{appName} connected</p>
        <MissingPermissionsNotice
          className="w-full"
          permissions={missingPermissions}
          onReconnect={onRetry}
          reconnectLabel="Try again"
        />
        <Button size="sm" variant="ghost" onClick={() => window.close()}>
          Close
        </Button>
      </div>
    );
  }

  if (fullPage && vaultId)
    return (
      <ConnectDone
        name={appName}
        vault={{ id: vaultId, name: vault.data?.name ?? null }}
        orgId={orgId}
      />
    );

  return (
    <div className="flex flex-col items-center gap-2 py-4">
      <p className="text-sm font-medium">{appName} connected successfully</p>
      <p className="text-muted-foreground text-xs">
        {stillOpen
          ? "You can close this tab."
          : `This window will close in ${countdown}s`}
      </p>
    </div>
  );
};

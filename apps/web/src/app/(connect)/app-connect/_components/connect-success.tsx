"use client";

import { useEffect, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import type { MissingPermission } from "@onecli/api/apps/missing-permissions";
import { MissingPermissionsNotice } from "@/lib/components/missing-permissions-notice";

interface ConnectSuccessProps {
  appName: string;
  appIcon: string;
  provider: string;
  agentName?: string;
  /** The freshly-CREATED connection. It rides the parent notification so the
   * dashboard can take exactly this account on: a vault's agent access, or
   * a shared item's vaults. Choosing happens there, in a full-width dialog,
   * not in this 520px popup. A reconnect or a re-added account never
   * carries it. */
  connectedId?: string;
  /** Requested permissions the user didn't grant. When set, the window stays
   * open so the user can read why and try again. */
  missingPermissions?: MissingPermission[];
  /** Re-run the consent screen for the same connection. */
  onRetry?: () => void;
  /** Where a tab that cannot close itself goes once the countdown ends: the
   * vault the account was connected in. An in-app path only. */
  returnTo?: string;
}

export const ConnectSuccess = ({
  appName,
  provider,
  agentName,
  connectedId,
  missingPermissions = [],
  onRetry,
  returnTo,
}: ConnectSuccessProps) => {
  const partial = missingPermissions.length > 0;
  const [countdown, setCountdown] = useState(3);
  // A tab the person opened (an agent's link) may not close itself: the
  // browser only lets a script close a window a script opened.
  const [stillOpen, setStillOpen] = useState(false);
  // No window opened this tab, so it will not close: it goes to the vault.
  const [leaving, setLeaving] = useState(false);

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

    setLeaving(!window.opener && !!returnTo);

    const interval = setInterval(() => {
      setCountdown((prev) => Math.max(prev - 1, 0));
    }, 1000);

    return () => clearInterval(interval);
  }, [provider, connectedId, partial, returnTo]);

  // The countdown's end: close, and if the browser left the tab open, send
  // it to the vault, or say it can be closed when there is nowhere to go.
  useEffect(() => {
    if (partial || countdown > 0) return;
    window.close();
    const timeout = setTimeout(() => {
      if (!window.opener && returnTo) window.location.href = returnTo;
      else setStillOpen(true);
    }, 300);
    return () => clearTimeout(timeout);
  }, [countdown, partial, returnTo]);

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

  const ending = stillOpen
    ? "You can close this tab."
    : leaving
      ? `Opening your vault in ${countdown}s`
      : null;

  return (
    <div className="flex flex-col items-center gap-2 py-4">
      <p className="text-sm font-medium">{appName} connected successfully</p>
      {agentName ? (
        <div className="text-muted-foreground text-center text-xs leading-relaxed">
          <p className="line-clamp-1">
            Go back to {agentName}. It will retry automatically.
          </p>
          <p className="text-muted-foreground/60">
            {ending ?? `Closing in ${countdown}s`}
          </p>
        </div>
      ) : (
        <p className="text-muted-foreground text-xs">
          {ending ?? `This window will close in ${countdown}s`}
        </p>
      )}
    </div>
  );
};

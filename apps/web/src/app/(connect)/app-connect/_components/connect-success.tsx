"use client";

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import type { MissingPermission } from "@onecli/api/apps/missing-permissions";
import { MissingPermissionsNotice } from "@/lib/components/missing-permissions-notice";
import { SameAccount } from "@/lib/connect/same-account";
import { ConnectDone } from "@/lib/connect/connect-done";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { useConnectedAccount } from "@/hooks/use-connect-session";
import { useLinkedVault } from "@/hooks/use-vault-link";
import { offeredService } from "@/lib/connect/asking-session";
import { NOTHING_GRANTED_LINE } from "@/lib/screens/sessions/session-service-words";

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
  /** The account the connect landed on: `connectedId`, or one that was there
   *  and signed in again. What the session that asked may be given. */
  accountId?: string;
  /** Requested permissions the user didn't grant. When set, the window stays
   * open so the user can read which, and add them. */
  missingPermissions?: MissingPermission[];
  /** What the user did allow, shown beside what is missing. */
  allowedPermissions?: MissingPermission[];
  /** The sign-in gave nothing an agent can use. */
  gaveNothing?: boolean;
  /** Re-run the consent screen for the same connection. */
  onRetry?: () => void;
  /** Set when the person was adding an account and chose one the vault has
   *  (`accountId`): signs in again, to choose a different one. */
  onChooseAnother?: () => void;
  /** The vault the account was connected in. A tab no window opened (an
   * agent's link) ends on what was connected there, and stays. */
  vaultId?: string;
  /** The vault's organization, when the connect knows it: the done
   *  screen's link then opens the vault at once. */
  orgId?: string;
  /** The agent session whose link opened the connect: the done screen
   *  offers to let it use the new account. */
  sessionId?: string;
}

export const ConnectSuccess = ({
  appName,
  provider,
  connectedId,
  accountId,
  missingPermissions = [],
  allowedPermissions = [],
  gaveNothing = false,
  onRetry,
  onChooseAnother,
  vaultId,
  orgId,
  sessionId,
}: ConnectSuccessProps) => {
  const queryClient = useQueryClient();
  const queryKeys = useQueryKeys();
  // Continue was pressed: what is missing was read, and the connect ends
  // like a full one.
  const [goesOn, setGoesOn] = useState(false);
  const partial = missingPermissions.length > 0 && !goesOn;
  // The person was adding an account and chose one that was there.
  const choosing = !!onChooseAnother;
  // The window waits: there is something left to choose.
  const stays = partial || choosing;
  const [countdown, setCountdown] = useState(3);
  // A tab the person opened (an agent's link) may not close itself: the
  // browser only lets a script close a window a script opened.
  const [stillOpen, setStillOpen] = useState(false);
  // An agent session waits on what the person does here. The address says
  // so, so the first paint is already the page they stay on.
  const asked = !!sessionId && !!vaultId;
  // No window opened this tab (an agent's link). Only the browser knows.
  const [ownTab, setOwnTab] = useState(false);
  // It says where the app is and stays, for the person to close.
  const fullPage = asked || ownTab;
  const vault = useLinkedVault(fullPage || choosing ? vaultId : undefined);
  // Which account it was. After a new sign-in a session asked for, the offer
  // to let it use the account names it instead.
  const connected = useConnectedAccount({
    vaultId: vaultId ?? "",
    orgId,
    named:
      vaultId && accountId && (choosing || (fullPage && !sessionId))
        ? { id: accountId, app: provider }
        : null,
  });
  const account = connected.data
    ? offeredService(connected.data, appName).account
    : null;

  // The window that opened this one waits for one word from it. Nothing was
  // added yet while a different account can still be chosen: the word is
  // said when the person closes the window instead, not when they go on to
  // sign in again (the next result says its own).
  const signsInAgain = useRef(false);
  const goOn = (to: () => void) => () => {
    signsInAgain.current = true;
    to();
  };

  useEffect(() => {
    const tell = () => {
      if (signsInAgain.current) return;
      window.opener?.postMessage(
        { type: "app-connected", provider, connectionId: connectedId },
        window.location.origin,
      );
    };
    if (choosing) window.addEventListener("pagehide", tell);
    else tell();
    return () => window.removeEventListener("pagehide", tell);
  }, [provider, connectedId, choosing]);

  useEffect(() => {
    // An agent's link opens a tab with an opener too, when a chat opens it
    // with a script. The dashboard's own connect window names no session.
    if (!vaultId || (window.opener && !asked)) return;
    setOwnTab(true);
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
  }, [asked, vaultId, orgId, queryClient, queryKeys]);

  // A partial grant keeps the window open: the user has something to fix.
  useEffect(() => {
    if (stays || fullPage) return;
    const interval = setInterval(() => {
      setCountdown((prev) => Math.max(prev - 1, 0));
    }, 1000);
    return () => clearInterval(interval);
  }, [stays, fullPage]);

  // The countdown's end: close, and if the browser left the tab open, say
  // it can be closed.
  useEffect(() => {
    if (stays || fullPage || countdown > 0) return;
    window.close();
    const timeout = setTimeout(() => setStillOpen(true), 300);
    return () => clearTimeout(timeout);
  }, [countdown, stays, fullPage]);

  // What was allowed and what was left out. The heading above already says
  // the app is connected.
  const notice = (
    <MissingPermissionsNotice
      permissions={missingPermissions}
      allowed={allowedPermissions}
    />
  );
  const addPermissions = onRetry ? (
    <Button variant="outline" onClick={goOn(onRetry)}>
      Add permissions
    </Button>
  ) : null;

  const leftOut = partial ? (
    <div className="flex w-full flex-col gap-2 text-left">
      {notice}
      {addPermissions}
    </div>
  ) : null;

  // Nothing was added: say which account it was, and let them choose.
  // What that sign-in left out is said too: it is what the account has now.
  if (onChooseAnother && !fullPage)
    return (
      <div className="flex flex-col items-center gap-3 py-4 text-center">
        <SameAccount
          appName={appName}
          where={
            vaultId ? vault.data?.name || "your vault" : "your organization"
          }
          account={account}
          loading={connected.isLoading}
          onChoose={goOn(onChooseAnother)}
        >
          {leftOut}
        </SameAccount>
      </div>
    );

  if (partial && !asked && !choosing)
    return (
      <div className="flex flex-col gap-4">
        {notice}
        {/* Side by side and as wide as the note: add what was left out now,
            or go on with what was given. */}
        <div className={cn("grid gap-2", onRetry && "grid-cols-2")}>
          {addPermissions}
          <Button
            onClick={() => {
              setGoesOn(true);
              // A window closes at once. A tab goes on to its done screen.
              setCountdown(0);
            }}
          >
            Continue
          </Button>
        </div>
      </div>
    );

  if (fullPage && vaultId)
    return (
      <ConnectDone
        name={appName}
        vault={{ id: vaultId, name: vault.data?.name ?? null }}
        orgId={orgId}
        accounts={account === null ? [] : [account]}
        naming={connected.isLoading}
        sameAccount={
          onChooseAnother && {
            account,
            loading: connected.isLoading,
            onChoose: goOn(onChooseAnother),
          }
        }
        // The agent's own button under it is the way on, so no Continue.
        notice={leftOut}
        // The heading of a partial sign-in stays after Continue.
        titled={missingPermissions.length > 0}
        session={
          sessionId && accountId
            ? {
                id: sessionId,
                may: {
                  named: { id: accountId, app: provider },
                  nothing: gaveNothing ? NOTHING_GRANTED_LINE : null,
                  said: choosing,
                },
              }
            : undefined
        }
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

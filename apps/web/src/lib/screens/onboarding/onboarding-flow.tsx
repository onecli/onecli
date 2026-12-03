"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ARRIVAL_GIVE_UP_MS,
  useVaultAgentPresence,
} from "@/hooks/use-connected-agents";
import { useCliLoginArrival } from "@/hooks/use-keys";
import { useFirstTestCall } from "@/hooks/use-v2-activity";
import { useVault } from "@/hooks/use-vaults";
import { screenPath } from "@/lib/navigation";
import { useAuth } from "@/providers/auth-provider";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ScreenError } from "@/lib/screens/screen-error";
import { AddItemDialog } from "@/lib/screens/add-item/add-item-dialog";
import { ConnectStep } from "./connect-step";
import { OnboardingChecklist } from "./onboarding-checklist";
import { OnboardingFrame } from "./onboarding-frame";

export interface OnboardingFlowProps {
  orgId: string;
  /** The vault the new account was given. Empty: the address named none. */
  vaultId: string;
  /** Sent on by the approval page the moment this person's terminal
   *  signed in: the page opens following the agent, before its first check
   *  answers. Only words on this page, never access. */
  fromTerminal?: boolean;
}

/**
 * The first-run page: a prompt with no secret to paste into an agent, then
 * a checklist that follows the agent's sign-in, its connection and its
 * first call through the gateway, until all three are done or 10 minutes
 * pass.
 */
export const OnboardingFlow = ({
  orgId,
  vaultId,
  fromTerminal = false,
}: OnboardingFlowProps) => {
  const router = useRouter();
  const { isAuthenticated, isLoading } = useAuth();
  const signedIn = !isLoading && isAuthenticated;
  useEffect(() => {
    if (!isLoading && !isAuthenticated) router.replace("/auth/login");
  }, [isLoading, isAuthenticated, router]);

  const vault = useVault(vaultId, { enabled: signedIn && vaultId !== "" });
  const [timedOut, setTimedOut] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  // Only a deadline timer, never a data fetch. React Query owns all polling.
  useEffect(() => {
    const timer = setTimeout(() => setTimedOut(true), ARRIVAL_GIVE_UP_MS);
    return () => clearTimeout(timer);
  }, []);
  const watching = signedIn && vault.isSuccess && !timedOut;
  const login = useCliLoginArrival(watching);
  const arrival = useVaultAgentPresence(vaultId, watching);
  const firstCall = useFirstTestCall(vaultId, watching);

  if (vaultId === "" || (vault.isError && isNotYours(vault.error))) {
    return (
      <main className="grid min-h-svh place-items-center px-6">
        <ScreenNotFound />
      </main>
    );
  }
  // A person who came from `onecli.sh/setup` signed in before this page,
  // and the setup started their agent or copied the prompt for them. The
  // page then follows along: the prompt is only for an agent not started.
  // Until the first check answers, only the approval page's word counts:
  // null (not known yet) for everyone else.
  const signedInAlready =
    login.data !== undefined ? login.data !== null : fromTerminal || null;
  return (
    <OnboardingFrame
      title={
        signedInAlready
          ? "Your agent is finishing the setup"
          : "Connect your manager agent"
      }
      subtitle={
        signedInAlready
          ? "This page follows along. Agent not started? Paste this prompt into it."
          : "Paste this into your agent, then approve its sign-in."
      }
      brand="bar"
      wide
      barAction={
        <Link
          href={screenPath(orgId)}
          className="text-muted-foreground hover:bg-muted-strong hover:text-foreground focus-visible:ring-ring rounded-md px-2.5 py-1.5 font-medium outline-none focus-visible:ring-2"
        >
          Skip for now
        </Link>
      }
    >
      <div className="flex flex-col gap-5">
        <ConnectStep />
        {vault.isError ? (
          <ScreenError
            title="Could not load your vault"
            requestId={requestIdOf(vault.error)}
            onRetry={() => void vault.refetch()}
          />
        ) : (
          <OnboardingChecklist
            orgId={orgId}
            vaultId={vaultId}
            signedIn={signedInAlready}
            agentName={arrival.data?.name ?? null}
            call={firstCall.data ?? null}
            timedOut={timedOut}
            isError={login.isError || arrival.isError || firstCall.isError}
            onAddApp={() => setAddOpen(true)}
          />
        )}
      </div>
      {vault.data ? (
        <AddItemDialog
          vault={{
            id: vaultId,
            name: vault.data.name,
            personal: vault.data.personal,
          }}
          open={addOpen}
          onOpenChange={setAddOpen}
        />
      ) : null}
    </OnboardingFrame>
  );
};

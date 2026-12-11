"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useFirstLiveSession } from "@/hooks/use-agent-sessions";
import { useComputerArrival } from "@/hooks/use-identities";
import { ARRIVAL_GIVE_UP_MS } from "@/hooks/use-poll-until-found";
import { useFirstTestCall } from "@/hooks/use-v2-activity";
import { useVault } from "@/hooks/use-vaults";
import { screenPath } from "@/lib/navigation";
import { useAuth } from "@/providers/auth-provider";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ScreenError } from "@/lib/screens/screen-error";
import { AddServiceDialog } from "@/lib/screens/add-service/add-service-dialog";
import { ClosedTerminalPrompt } from "./closed-terminal-prompt";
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
 * a checklist that follows the agent's sign-in, its first live agent
 * session and its first call through the gateway, until all three are done. A page left
 * alone stops asking after 10 minutes, and asks again when the person
 * comes back to it. Once the terminal has signed in, the page sends the
 * person back to it, with the prompt only behind a link.
 */
export const OnboardingFlow = ({
  orgId,
  vaultId,
  fromTerminal = false,
}: OnboardingFlowProps) => {
  const router = useRouter();
  const { isAuthenticated, isLoading, user } = useAuth();
  const signedIn = !isLoading && isAuthenticated;
  useEffect(() => {
    if (!isLoading && !isAuthenticated) router.replace("/auth/login");
  }, [isLoading, isAuthenticated, router]);

  const vault = useVault(vaultId, { enabled: signedIn && vaultId !== "" });
  const [timedOut, setTimedOut] = useState(false);
  // Each round of watching starts a new 10-minute deadline.
  const [round, setRound] = useState(0);
  const [addOpen, setAddOpen] = useState(false);
  // Only a deadline timer, never a data fetch. React Query owns all polling.
  useEffect(() => {
    const timer = setTimeout(() => setTimedOut(true), ARRIVAL_GIVE_UP_MS);
    return () => clearTimeout(timer);
  }, [round]);
  // Past the deadline, the person coming back (from their terminal, or
  // another tab) starts a new round, so the checklist never stays behind
  // what the agent did meanwhile.
  useEffect(() => {
    if (!timedOut) return;
    const resume = () => {
      if (document.visibilityState !== "visible") return;
      setTimedOut(false);
      setRound((n) => n + 1);
    };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [timedOut]);
  const watching = signedIn && vault.isSuccess && !timedOut;
  const login = useComputerArrival(watching);
  const session = useFirstLiveSession(vaultId, watching);
  const firstCall = useFirstTestCall(vaultId, watching);

  if (vaultId === "" || (vault.isError && isNotYours(vault.error))) {
    return (
      <main className="grid min-h-svh place-items-center px-6">
        <ScreenNotFound />
      </main>
    );
  }
  // Once a terminal signed in (`onecli.sh/start`, or an agent that ran
  // `onecli login`), the next step happens there: the setup offers to start
  // an agent with the prompt, or the agent carries on. The page sends the
  // person back to it and follows along, with the prompt behind a link for
  // a terminal that is gone. Until the first check answers, only the
  // approval page's word counts: null (not known yet) for everyone else.
  const signedInAlready =
    login.data !== undefined ? login.data !== null : fromTerminal || null;
  return (
    <OnboardingFrame
      title={
        signedInAlready
          ? "Go back to your terminal"
          : "Connect your manager agent"
      }
      subtitle={
        signedInAlready
          ? "Your agent finishes the setup there. This page follows along."
          : "Paste this into your agent, then approve its sign-in."
      }
      brand="bar"
      wide
      barAction={
        <Link
          href={screenPath(orgId)}
          className="text-foreground hover:bg-muted-strong focus-visible:ring-ring rounded-md px-2.5 py-1.5 font-semibold outline-none focus-visible:ring-2"
        >
          Skip for now
        </Link>
      }
    >
      <div className="flex flex-col gap-5">
        {signedInAlready ? null : <ConnectStep />}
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
            sessionName={session.data?.name ?? null}
            call={firstCall.data ?? null}
            timedOut={timedOut}
            isError={login.isError || session.isError || firstCall.isError}
            onAddApp={() => setAddOpen(true)}
          />
        )}
        {signedInAlready ? (
          <ClosedTerminalPrompt signedInAs={user?.email ?? null} />
        ) : null}
      </div>
      {vault.data ? (
        <AddServiceDialog
          vault={{
            id: vaultId,
            name: vault.data.name,
            logoUrl: vault.data.logoUrl,
          }}
          open={addOpen}
          onOpenChange={setAddOpen}
        />
      ) : null}
    </OnboardingFrame>
  );
};

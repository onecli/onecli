"use client";

import { useEffect, useId } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@onecli/ui/components/button";
import { useDeviceArrival } from "@/hooks/use-devices";
import { useVault } from "@/hooks/use-vaults";
import { useWatchWindow } from "@/hooks/use-watch-window";
import { vaultPath } from "@/lib/navigation";
import { useAuth } from "@/providers/auth-provider";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ScreenError } from "@/lib/screens/screen-error";
import { CliSetupStep } from "./cli-setup-step";
import { ConnectStep } from "./connect-step";
import { OnboardingFrame } from "./onboarding-frame";
import { SignInStatus } from "./sign-in-status";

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
 * The first-run page: the two lines that install and sign in the CLI, the
 * same with a prompt for a coding agent to do it, and a line that follows
 * the sign-in. Once it is there, the page opens the vault, whose Get
 * started card takes over (a service, an agent session). A page left alone
 * stops asking after 10 minutes, and asks again when the person comes
 * back to it.
 */
export const OnboardingFlow = ({
  orgId,
  vaultId,
  fromTerminal = false,
}: OnboardingFlowProps) => {
  const router = useRouter();
  const agentWay = useId();
  const { isAuthenticated, isLoading } = useAuth();
  const signedIn = !isLoading && isAuthenticated;
  useEffect(() => {
    if (!isLoading && !isAuthenticated) router.replace("/auth/login");
  }, [isLoading, isAuthenticated, router]);

  const vault = useVault(vaultId, { enabled: signedIn && vaultId !== "" });
  const watchWindow = useWatchWindow();
  const login = useDeviceArrival(signedIn && vault.isSuccess && watchWindow);
  const home = vaultPath(orgId, vaultId);
  // The sign-in is there: nothing is left to do here. Only the check's
  // own answer opens the vault, never the approval page's word.
  const arrived = login.data !== undefined && login.data !== null;
  useEffect(() => {
    if (arrived) router.replace(home);
  }, [arrived, router, home]);

  if (vaultId === "" || (vault.isError && isNotYours(vault.error))) {
    return (
      <main className="grid min-h-svh place-items-center px-6">
        <ScreenNotFound />
      </main>
    );
  }
  // Until the first check answers, only the approval page's word counts:
  // null (not known yet) for everyone else.
  const signedInAlready =
    login.data !== undefined ? login.data !== null : fromTerminal || null;
  return (
    <OnboardingFrame
      title={signedInAlready ? "You are signed in" : "Set up the CLI"}
      subtitle={
        signedInAlready
          ? "Opening your vault."
          : "Run these in your terminal, then approve the sign-in."
      }
      brand="bar"
      wide
    >
      <div className="flex flex-col gap-5">
        {signedInAlready ? null : (
          <>
            <CliSetupStep />
            <section aria-labelledby={agentWay} className="flex flex-col gap-2">
              <h2 id={agentWay} className="font-medium">
                Or let your coding agent do it
              </h2>
              <ConnectStep />
            </section>
          </>
        )}
        {vault.isError ? (
          <ScreenError
            title="Could not load your vault"
            requestId={requestIdOf(vault.error)}
            onRetry={() => void vault.refetch()}
          />
        ) : (
          <SignInStatus
            signedIn={signedInAlready}
            timedOut={!watchWindow}
            isError={login.isError}
          />
        )}
        {/* Signed in, the vault is opening: there is nothing to skip. */}
        {signedInAlready ? null : (
          <Button asChild variant="ghost" className="self-center">
            <Link href={home}>Skip for now</Link>
          </Button>
        )}
      </div>
    </OnboardingFrame>
  );
};

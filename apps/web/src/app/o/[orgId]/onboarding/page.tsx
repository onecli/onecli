import type { Metadata } from "next";
import { OnboardingFlow } from "@/lib/screens/onboarding/onboarding-flow";

export const metadata: Metadata = { title: "Connect your manager agent" };

interface Props {
  params: Promise<{ orgId: string }>;
  searchParams: Promise<{
    vault?: string | string[];
    from?: string | string[];
  }>;
}

/**
 * The first-run steps of a new account. Under `/o/<orgId>` so every call
 * is scoped by the address, and outside the dashboard's route group so it
 * draws its own full page and not the shell. No database read here: the
 * steps read `/v2` through their hooks, and the API decides what the
 * person may see.
 */
export default async function OnboardingPage({ params, searchParams }: Props) {
  const { orgId } = await params;
  const { vault, from } = await searchParams;
  return (
    <OnboardingFlow
      orgId={orgId}
      vaultId={typeof vault === "string" ? vault : ""}
      fromTerminal={from === "terminal"}
    />
  );
}

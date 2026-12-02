"use client";

import { useYourAgent } from "@/hooks/use-keys";
import { ConnectAgentButton } from "@/lib/screens/your-agent/connect-agent-button";
import { SignInCard } from "@/lib/screens/your-agent/sign-in-card";
import { YourAgentRow } from "@/lib/screens/your-agent/your-agent-row";
import { YourAgentSkeleton } from "@/lib/screens/your-agent/your-agent-skeleton";

/**
 * The Overview's first block. Before the person's agent signs in: Sign in
 * your agent, which waits for it and turns into the next state on its
 * own. Once it has: one slim line for it, with Connect an agent.
 */
export const ConnectAgentCard = () => {
  const yourAgent = useYourAgent({ wait: true });
  if (yourAgent.isPending) return <YourAgentSkeleton place="overview" />;
  if (yourAgent.key)
    return (
      <YourAgentRow
        place="overview"
        kind={yourAgent.key.agentKind}
        aside={<ConnectAgentButton />}
      />
    );
  return <SignInCard place="overview" />;
};

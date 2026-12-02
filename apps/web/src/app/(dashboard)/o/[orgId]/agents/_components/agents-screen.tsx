"use client";

import { useSearchParams } from "next/navigation";
import { PageHeader } from "@dashboard/page-header";
import { useYourAgent } from "@/hooks/use-keys";
import { agentsPath } from "@/lib/navigation";
import { AgentList, agentSearchFrom } from "@/lib/screens/agents/agent-list";
import { dayOf } from "@/lib/screens/agents/agent-words";
import { ConnectAgentButton } from "@/lib/screens/your-agent/connect-agent-button";
import { SignInCard } from "@/lib/screens/your-agent/sign-in-card";
import { YourAgentRow } from "@/lib/screens/your-agent/your-agent-row";
import { YourAgentSkeleton } from "@/lib/screens/your-agent/your-agent-skeleton";
import { AGENTS_DESCRIPTION, AgentsSection } from "./agents-section";

export interface AgentsScreenProps {
  orgId: string;
}

/**
 * Agents: Your agent, then every agent connected to the vaults the person
 * can use. Your agent is the sign-in card until the person's agent signs
 * in (Connect an agent is off until then), and its line after. The list
 * is always there, with search, a Vault filter and pages in the URL
 * (`?q=`, `?vault=`, `?cursor=`).
 */
export const AgentsScreen = ({ orgId }: AgentsScreenProps) => {
  const params = useSearchParams();
  const yourAgent = useYourAgent({ wait: true });
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Agents"
        description={AGENTS_DESCRIPTION}
        action={<ConnectAgentButton />}
      />
      <AgentsSection title="Your agent">
        {yourAgent.isPending ? (
          <YourAgentSkeleton place="agents" />
        ) : yourAgent.key ? (
          <YourAgentRow
            place="agents"
            kind={yourAgent.key.agentKind}
            aside={
              <p className="text-muted-foreground text-[13px]">
                Signed in {dayOf(yourAgent.key.createdAt)}
              </p>
            }
          />
        ) : (
          <SignInCard place="agents" />
        )}
      </AgentsSection>
      <AgentsSection title="Connected to vaults">
        <AgentList
          orgId={orgId}
          place={{
            vault: params.get("vault") || null,
            q: agentSearchFrom(params.get("q")),
            cursor: params.get("cursor") || null,
          }}
          hrefOf={(place) => agentsPath(orgId, place)}
          connect={<ConnectAgentButton />}
        />
      </AgentsSection>
    </div>
  );
};

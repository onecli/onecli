"use client";

import { Skeleton } from "@onecli/ui/components/skeleton";
import { useMe } from "@/hooks/use-me";
import { AgentTile } from "@/lib/screens/agents/agent-tile";
import { yourAgentName } from "@/lib/screens/agents/agent-prompt";
import type { YourAgentPlace } from "./sign-in-card-layout";
import { YourAgentRowLayout } from "./your-agent-row-layout";

export interface YourAgentRowProps {
  place: YourAgentPlace;
  /** Which agent signed in (claude, codex, ...). null: unknown. */
  kind: string | null;
  /** On the right: Connect an agent, or the day it signed in. */
  aside: React.ReactNode;
}

/**
 * The person's signed-in agent: "Tomer's Claude", Acts as you, and what
 * it can do. The name waits for the person's own name rather than
 * showing "Your agent" first and then changing.
 */
export const YourAgentRow = ({ place, kind, aside }: YourAgentRowProps) => {
  const me = useMe();
  return (
    <YourAgentRowLayout
      place={place}
      tile={<AgentTile kind={kind} />}
      name={
        me.isPending ? (
          <Skeleton className="my-0.5 h-4 w-28" />
        ) : (
          yourAgentName(me.data?.user, kind)
        )
      }
      aside={aside}
    />
  );
};

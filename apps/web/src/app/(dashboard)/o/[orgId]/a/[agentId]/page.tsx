import { Suspense } from "react";
import type { Metadata } from "next";
import { AgentScreen } from "./_components/agent-screen";
import { AgentScreenSkeleton } from "./_components/agent-screen-skeleton";

export const metadata: Metadata = { title: "Agent" };

interface Props {
  params: Promise<{ orgId: string; agentId: string }>;
}

export default async function AgentPage({ params }: Props) {
  const { orgId, agentId } = await params;
  return (
    // The screen reads `?tab=` and the log's filters in the browser.
    <Suspense fallback={<AgentScreenSkeleton />}>
      <AgentScreen orgId={orgId} agentId={agentId} />
    </Suspense>
  );
}

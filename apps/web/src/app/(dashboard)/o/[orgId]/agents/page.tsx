import { Suspense } from "react";
import type { Metadata } from "next";
import { AgentsScreen } from "./_components/agents-screen";
import { AgentsScreenSkeleton } from "./_components/agents-screen-skeleton";

export const metadata: Metadata = { title: "Agents" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function AgentsPage({ params }: Props) {
  const { orgId } = await params;
  return (
    // The screen reads `?q=`, `?vault=` and `?cursor=` in the browser.
    <Suspense fallback={<AgentsScreenSkeleton />}>
      <AgentsScreen orgId={orgId} />
    </Suspense>
  );
}

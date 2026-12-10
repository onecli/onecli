import { Suspense } from "react";
import type { Metadata } from "next";
import { SessionScreen } from "./_components/session-screen";
import { SessionScreenSkeleton } from "./_components/session-screen-skeleton";

export const metadata: Metadata = { title: "Agent session" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string; sessionId: string }>;
}

export default async function SessionPage({ params }: Props) {
  const { orgId, vaultId, sessionId } = await params;
  return (
    // The screen reads `?tab=`, `?request=` and the log's filters in the
    // browser.
    <Suspense fallback={<SessionScreenSkeleton />}>
      <SessionScreen orgId={orgId} vaultId={vaultId} sessionId={sessionId} />
    </Suspense>
  );
}

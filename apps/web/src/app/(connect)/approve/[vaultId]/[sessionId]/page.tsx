import { Suspense } from "react";
import type { Metadata } from "next";
import { APPROVE_PREVIEW } from "@/lib/link-previews";
import { ApprovePage } from "./_components/approve-page";
import { ApproveSkeleton } from "./_components/approve-skeleton";

export const metadata: Metadata = APPROVE_PREVIEW;

interface Props {
  params: Promise<{ vaultId: string; sessionId: string }>;
}

/**
 * `/approve/<vaultId>/<sessionId>`: the link `onecli` prints when the
 * gateway holds a call of an agent session. One request, explained, with
 * Deny and Approve, and nothing of the dashboard around it. See details in
 * the dashboard's lists adds `?request=<id>`, to open on that request.
 */
export default async function Page({ params }: Props) {
  const { vaultId, sessionId } = await params;
  return (
    <Suspense fallback={<ApproveSkeleton />}>
      <ApprovePage vaultId={vaultId} sessionId={sessionId} />
    </Suspense>
  );
}

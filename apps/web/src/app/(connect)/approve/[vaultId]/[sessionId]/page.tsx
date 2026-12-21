import type { Metadata } from "next";
import { ApprovePage } from "./_components/approve-page";
import { PAGE_TITLE } from "./_components/approve-words";

export const metadata: Metadata = { title: PAGE_TITLE };

interface Props {
  params: Promise<{ vaultId: string; sessionId: string }>;
}

/**
 * `/approve/<vaultId>/<sessionId>`: the link `onecli` prints when the
 * gateway holds a call of an agent session. One request, explained, with
 * Deny and Approve, and nothing of the dashboard around it.
 */
export default async function Page({ params }: Props) {
  const { vaultId, sessionId } = await params;
  return <ApprovePage vaultId={vaultId} sessionId={sessionId} />;
}

import { redirect } from "next/navigation";
import { sessionPath } from "@/lib/navigation";

interface Props {
  params: Promise<{ orgId: string; vaultId: string; sessionId: string }>;
}

/**
 * A session has no page of its own: it opens in a panel over its vault's
 * list. An old link to one lands there.
 */
export default async function SessionPage({ params }: Props) {
  const { orgId, vaultId, sessionId } = await params;
  redirect(sessionPath(orgId, vaultId, sessionId));
}

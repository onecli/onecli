import { Suspense } from "react";
import type { Metadata } from "next";
import { VaultSessionsScreen } from "../_components/vault-sessions-screen";
import { VaultSessionsSkeleton } from "../_components/vault-sessions-skeleton";

export const metadata: Metadata = { title: "Agent sessions" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string }>;
}

export default async function VaultSessionsPage({ params }: Props) {
  const { orgId, vaultId } = await params;
  return (
    // The screen reads `?q=` and `?cursor=` in the browser.
    <Suspense fallback={<VaultSessionsSkeleton />}>
      <VaultSessionsScreen orgId={orgId} vaultId={vaultId} />
    </Suspense>
  );
}

import { Suspense } from "react";
import type { Metadata } from "next";
import { VaultActivityScreen } from "../_components/vault-activity-screen";
import { VaultActivitySkeleton } from "../_components/vault-activity-skeleton";

export const metadata: Metadata = { title: "Activity" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string }>;
}

export default async function VaultActivityPage({ params }: Props) {
  const { orgId, vaultId } = await params;
  return (
    // The log reads its filters and its page in the browser.
    <Suspense fallback={<VaultActivitySkeleton />}>
      <VaultActivityScreen orgId={orgId} vaultId={vaultId} />
    </Suspense>
  );
}

import { Suspense } from "react";
import type { Metadata } from "next";
import { VaultScreen } from "./_components/vault-screen";
import { VaultScreenSkeleton } from "./_components/vault-screen-skeleton";

export const metadata: Metadata = { title: "Vault" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string }>;
}

export default async function VaultPage({ params }: Props) {
  const { orgId, vaultId } = await params;
  return (
    // The screen reads `?tab=` and `?cursor=` in the browser.
    <Suspense fallback={<VaultScreenSkeleton />}>
      <VaultScreen orgId={orgId} vaultId={vaultId} />
    </Suspense>
  );
}

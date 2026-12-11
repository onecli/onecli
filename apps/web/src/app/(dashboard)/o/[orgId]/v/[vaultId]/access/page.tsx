import { Suspense } from "react";
import type { Metadata } from "next";
import { VaultAccessScreen } from "../_components/vault-access-screen";
import { VaultAccessSkeleton } from "../_components/vault-access-skeleton";

export const metadata: Metadata = { title: "Access" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string }>;
}

export default async function VaultAccessPage({ params }: Props) {
  const { orgId, vaultId } = await params;
  return (
    // The screen reads its tab and its list's place in the browser.
    <Suspense fallback={<VaultAccessSkeleton />}>
      <VaultAccessScreen orgId={orgId} vaultId={vaultId} />
    </Suspense>
  );
}

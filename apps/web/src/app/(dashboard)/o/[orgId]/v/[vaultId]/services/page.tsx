import { Suspense } from "react";
import type { Metadata } from "next";
import { VaultServicesScreen } from "../_components/vault-services-screen";
import { VaultServicesSkeleton } from "../_components/vault-services-skeleton";

export const metadata: Metadata = { title: "Services" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string }>;
}

export default async function VaultServicesPage({ params }: Props) {
  const { orgId, vaultId } = await params;
  return (
    // The screen reads `?cursor=` and `?add=` in the browser.
    <Suspense fallback={<VaultServicesSkeleton />}>
      <VaultServicesScreen orgId={orgId} vaultId={vaultId} />
    </Suspense>
  );
}

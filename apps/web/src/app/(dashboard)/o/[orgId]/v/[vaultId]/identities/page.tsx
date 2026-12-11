import { Suspense } from "react";
import type { Metadata } from "next";
import { VaultIdentitiesScreen } from "../_components/vault-identities-screen";
import { VaultIdentitiesSkeleton } from "../_components/vault-identities-skeleton";

export const metadata: Metadata = { title: "Identities" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string }>;
}

export default async function VaultIdentitiesPage({ params }: Props) {
  const { orgId, vaultId } = await params;
  return (
    // The screen reads each list's place in the browser.
    <Suspense fallback={<VaultIdentitiesSkeleton />}>
      <VaultIdentitiesScreen orgId={orgId} vaultId={vaultId} />
    </Suspense>
  );
}

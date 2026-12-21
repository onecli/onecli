import { Suspense } from "react";
import type { Metadata } from "next";
import { ConnectCardSkeleton } from "./_components/connect-card-skeleton";
import { VaultConnect } from "./_components/vault-connect";

export const metadata: Metadata = { title: "Connect" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string }>;
}

/**
 * One connect into a vault, full page with nothing of the dashboard around
 * it: what an agent's link (`/v/<vault>?add=gmail`) opens once the vault is
 * found. The query is the short link's own (`?add=<app>` or
 * `?add=<host>`).
 */
export default async function VaultConnectPage({ params }: Props) {
  const { orgId, vaultId } = await params;
  return (
    <Suspense fallback={<ConnectCardSkeleton />}>
      <VaultConnect orgId={orgId} vaultId={vaultId} />
    </Suspense>
  );
}

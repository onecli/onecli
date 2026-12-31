import type { Metadata } from "next";
import { VaultOverviewScreen } from "./_components/vault-overview-screen";

export const metadata: Metadata = { title: "Vault overview" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string }>;
}

export default async function VaultOverviewPage({ params }: Props) {
  const { orgId, vaultId } = await params;
  return <VaultOverviewScreen orgId={orgId} vaultId={vaultId} />;
}

import type { Metadata } from "next";
import { SECRET_MANAGERS_TITLE } from "@/lib/screens/sources/source-words";
import { VaultSecretManagersScreen } from "../_components/vault-secret-managers-screen";

export const metadata: Metadata = { title: SECRET_MANAGERS_TITLE };

interface Props {
  params: Promise<{ orgId: string; vaultId: string }>;
}

export default async function VaultSecretManagersPage({ params }: Props) {
  const { orgId, vaultId } = await params;
  return <VaultSecretManagersScreen orgId={orgId} vaultId={vaultId} />;
}

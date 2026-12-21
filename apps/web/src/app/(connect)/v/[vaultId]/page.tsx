import { Suspense } from "react";
import type { Metadata } from "next";
import { ConnectPending } from "@/lib/connect/connect-pending";
import { VaultLinkForward } from "@/lib/dashboard/vault-link-forward";

export const metadata: Metadata = { title: "OneCLI" };

interface Props {
  params: Promise<{ vaultId: string }>;
}

/**
 * The short link `/v/<vaultId>`: what the gateway and the API print. It
 * names no organization, so the browser finds it and forwards: a connect
 * (`?add=`) to the vault's connect page, full page, and anything else into
 * the vault's dashboard (`VaultLinkForward`).
 */
export default async function VaultLinkPage({ params }: Props) {
  const { vaultId } = await params;
  return (
    // The forwarder reads the link's query in the browser.
    <Suspense fallback={<ConnectPending label="Opening the link" />}>
      <VaultLinkForward vaultId={vaultId} />
    </Suspense>
  );
}

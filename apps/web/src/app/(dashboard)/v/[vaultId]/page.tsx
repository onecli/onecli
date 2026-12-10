import { Suspense } from "react";
import type { Metadata } from "next";
import { SectionSkeleton } from "@/lib/dashboard/shell/section-skeleton";
import { VaultLinkForward } from "@/lib/dashboard/vault-link-forward";

export const metadata: Metadata = { title: "Vault" };

interface Props {
  params: Promise<{ vaultId: string }>;
}

/**
 * The short link `/v/<vaultId>`: what the gateway and the API print. It
 * names no organization, so the browser finds it and forwards into the
 * vault (`VaultLinkForward`).
 */
export default async function VaultLinkPage({ params }: Props) {
  const { vaultId } = await params;
  return (
    // The forwarder reads the link's query in the browser.
    <Suspense fallback={<SectionSkeleton label="Opening the vault" />}>
      <VaultLinkForward vaultId={vaultId} />
    </Suspense>
  );
}

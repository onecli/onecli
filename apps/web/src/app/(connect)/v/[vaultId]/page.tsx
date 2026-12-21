import { Suspense } from "react";
import type { Metadata } from "next";
import { ConnectPending } from "@/lib/connect/connect-pending";
import { VaultLinkForward } from "@/lib/dashboard/vault-link-forward";
import { vaultLinkMetadata, type PageQuery } from "@/lib/link-previews";

interface Props {
  params: Promise<{ vaultId: string }>;
  searchParams: Promise<PageQuery>;
}

/** A chat app's card for the link: what its query asks of the person. */
export const generateMetadata = async ({
  searchParams,
}: Pick<Props, "searchParams">): Promise<Metadata> =>
  vaultLinkMetadata(await searchParams);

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

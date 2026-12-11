import { Suspense } from "react";
import type { Metadata } from "next";
import { IdentityScreen } from "./_components/identity-screen";
import { IdentityScreenSkeleton } from "./_components/identity-screen-skeleton";

export const metadata: Metadata = { title: "Identity" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string; identityId: string }>;
}

export default async function IdentityPage({ params }: Props) {
  const { orgId, vaultId, identityId } = await params;
  return (
    // The screen reads the place in its agent sessions in the browser.
    <Suspense fallback={<IdentityScreenSkeleton />}>
      <IdentityScreen orgId={orgId} vaultId={vaultId} identityId={identityId} />
    </Suspense>
  );
}

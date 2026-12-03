import { Suspense } from "react";
import type { Metadata } from "next";
import { VaultsScreen } from "./_components/vaults-screen";
import { VaultsScreenSkeleton } from "./_components/vaults-screen-skeleton";

export const metadata: Metadata = { title: "Vaults" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function VaultsPage({ params }: Props) {
  const { orgId } = await params;
  return (
    // The screen reads `?q=` and `?cursor=` in the browser.
    <Suspense fallback={<VaultsScreenSkeleton />}>
      <VaultsScreen orgId={orgId} />
    </Suspense>
  );
}

import { Suspense } from "react";
import type { Metadata } from "next";
import { MachineScreen } from "./_components/machine-screen";
import { MachineScreenSkeleton } from "./_components/machine-screen-skeleton";

export const metadata: Metadata = { title: "Machine" };

interface Props {
  params: Promise<{ orgId: string; vaultId: string; machineId: string }>;
}

export default async function MachinePage({ params }: Props) {
  const { orgId, vaultId, machineId } = await params;
  return (
    // The screen reads the place in its agent sessions in the browser.
    <Suspense fallback={<MachineScreenSkeleton />}>
      <MachineScreen orgId={orgId} vaultId={vaultId} machineId={machineId} />
    </Suspense>
  );
}

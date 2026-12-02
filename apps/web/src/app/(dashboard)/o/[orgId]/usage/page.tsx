import { Suspense } from "react";
import type { Metadata } from "next";
import { UsageScreen } from "./_components/usage-screen";
import { UsageScreenSkeleton } from "./_components/usage-screen-skeleton";

export const metadata: Metadata = { title: "Usage" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function UsagePage({ params }: Props) {
  const { orgId } = await params;
  return (
    // The screen reads `?vault=` and `?agent=` in the browser.
    <Suspense fallback={<UsageScreenSkeleton />}>
      <UsageScreen orgId={orgId} />
    </Suspense>
  );
}

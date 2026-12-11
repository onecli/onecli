import { Suspense } from "react";
import type { Metadata } from "next";
import { UsageActivityScreen } from "./_components/usage-activity-screen";
import { UsageActivitySkeleton } from "./_components/usage-activity-skeleton";

export const metadata: Metadata = { title: "Activity" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function UsageActivityPage({ params }: Props) {
  const { orgId } = await params;
  return (
    // The log reads its filters and its page in the browser.
    <Suspense fallback={<UsageActivitySkeleton />}>
      <UsageActivityScreen orgId={orgId} />
    </Suspense>
  );
}

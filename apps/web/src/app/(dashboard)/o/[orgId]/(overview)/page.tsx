import type { Metadata } from "next";
import { PageHeader } from "@dashboard/page-header";
import { ConnectAgentCard } from "../_components/connect-agent-card";
import { OverviewTiles } from "../_components/overview-tiles";
import { RequestsBox } from "../_components/requests-box";

export const metadata: Metadata = { title: "Overview" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function OverviewPage({ params }: Props) {
  const { orgId } = await params;
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Overview" />
      {/* One column: connecting an agent leads, the totals sum it up, the
          chart shows the days. 20px apart. */}
      <div className="flex min-w-0 flex-col gap-5">
        <ConnectAgentCard />
        <OverviewTiles />
        <RequestsBox orgId={orgId} />
      </div>
    </div>
  );
}

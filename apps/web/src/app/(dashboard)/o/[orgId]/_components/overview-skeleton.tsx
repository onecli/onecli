import { PageHeader } from "@dashboard/page-header";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { YourAgentSkeleton } from "@/lib/screens/your-agent/your-agent-skeleton";
import { RequestsBoxSkeleton } from "./requests-box-skeleton";
import { TileSkeleton } from "./tile-skeleton";
import { TotalsStrip } from "./totals-strip";

/**
 * The overview while it loads, drawn from the page's own pieces: the
 * title, the signed-in line or the sign-in card in the shape this browser
 * saw last, the totals strip with its four cells, and the requests card at
 * the chart's height. So the page lands without a jump, at every width.
 */
export const OverviewSkeleton = () => (
  <ScreenSkeleton label="Loading overview">
    <PageHeader title="Overview" />
    <div aria-hidden="true" className="flex min-w-0 flex-col gap-5">
      <YourAgentSkeleton place="overview" />
      <TotalsStrip>
        <TileSkeleton label="Requests today" />
        <TileSkeleton label="Agents" />
        <TileSkeleton label="Items protected" />
        <TileSkeleton label="Vaults" />
      </TotalsStrip>
      <RequestsBoxSkeleton />
    </div>
  </ScreenSkeleton>
);

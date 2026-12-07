import { Skeleton } from "@onecli/ui/components/skeleton";
import { PageHeader } from "@dashboard/page-header";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";
import { ConnectAgentButtonSkeleton } from "@/lib/screens/your-agent/connect-agent-button-skeleton";
import { YourAgentSkeleton } from "@/lib/screens/your-agent/your-agent-skeleton";
import { AgentsSection } from "./agents-section";

/**
 * Agents while the page loads, shaped like `AgentsScreen`: its real title
 * and section heading (they never change), Connect an agent, the signed-in
 * line or the sign-in card as this browser saw it last, then the search,
 * the Vault filter and the list.
 */
export const AgentsScreenSkeleton = () => (
  <ScreenSkeleton label="Loading agents">
    <PageHeader title="Agents" action={<ConnectAgentButtonSkeleton />} />
    <YourAgentSkeleton place="agents" />
    <AgentsSection title="Connected to vaults">
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <Skeleton className="h-9 w-full sm:max-w-xs" />
          <Skeleton className="h-9 w-full sm:w-56" />
        </div>
        <TableSkeleton rows={5} />
      </div>
    </AgentsSection>
  </ScreenSkeleton>
);

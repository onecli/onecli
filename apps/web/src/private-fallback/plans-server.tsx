// `@private/plans-server` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). No plans here: the page points at the hosted
// product.
import { PageHeader } from "@dashboard/page-header";
import { AvailableOnCloudCard } from "@/lib/components/available-on-cloud-card";

/** The page's name, in its header and its browser tab alike. */
export const planTitle = (): string => "Plan and usage";

export const PlanScreen = () => (
  <div className="flex flex-col gap-6">
    <PageHeader title={planTitle()} />
    <AvailableOnCloudCard>
      Pick a plan with more credits, and see this month&apos;s usage by day.
    </AvailableOnCloudCard>
  </div>
);

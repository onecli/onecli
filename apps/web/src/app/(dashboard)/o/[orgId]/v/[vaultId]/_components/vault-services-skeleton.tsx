import { PageHeader } from "@dashboard/page-header";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { ServicesTableSkeleton } from "./services-table-skeleton";
import {
  SERVICE_KIND_LABELS,
  SERVICE_KIND_TABS,
  serviceKindTab,
  type ServiceKindFilter,
} from "./service-kind-words";

export interface VaultServicesSkeletonProps {
  /** `?kind=`, when the page knows it: its tab is the one marked. */
  kind?: ServiceKindFilter;
}

/**
 * A vault's Services while it loads, shaped like `VaultServicesScreen`:
 * the title with the menu and Add service, the kind bar, then the table.
 */
export const VaultServicesSkeleton = ({
  kind = null,
}: VaultServicesSkeletonProps) => {
  const tab = serviceKindTab(kind);
  return (
    <ScreenSkeleton label="Loading services">
      <PageHeader
        title="Services"
        action={
          <div aria-hidden="true" className="flex items-center gap-2">
            <Skeleton className="size-8" />
            <Skeleton className="h-8 w-28" />
          </div>
        }
      />
      <div className="flex flex-col gap-4">
        <SlidingBarSkeleton
          labels={SERVICE_KIND_LABELS}
          current={SERVICE_KIND_TABS.indexOf(tab)}
          className="w-full"
        />
        <ServicesTableSkeleton column={tab.column} />
      </div>
    </ScreenSkeleton>
  );
};

import { PageHeader } from "@dashboard/page-header";
import { Plus } from "lucide-react";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { TabsActionRowSkeleton } from "@/lib/components/tabs-action-row-skeleton";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { VaultRowMenuSkeleton } from "@/lib/screens/vaults/vault-row-menu-skeleton";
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
 * the title, the kind bar with the menu and Add service at the end of its
 * line, then the table.
 */
export const VaultServicesSkeleton = ({
  kind = null,
}: VaultServicesSkeletonProps) => {
  const tab = serviceKindTab(kind);
  return (
    <ScreenSkeleton label="Loading services">
      <PageHeader title="Services" about="services" />
      <div className="flex flex-col gap-4">
        <TabsActionRowSkeleton
          tabs={
            <SlidingBarSkeleton
              labels={SERVICE_KIND_LABELS}
              current={SERVICE_KIND_TABS.indexOf(tab)}
              className="w-full"
            />
          }
        >
          {/* The menu (44px on a touch screen) and Add service, each at
              the page's own size. */}
          <VaultRowMenuSkeleton />
          <ButtonSkeleton label="Add service" icon={Plus} />
        </TabsActionRowSkeleton>
        <ServicesTableSkeleton column={tab.column} />
      </div>
    </ScreenSkeleton>
  );
};

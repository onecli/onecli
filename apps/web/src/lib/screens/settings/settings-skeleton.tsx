import { PageHeader } from "@dashboard/page-header";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { settingsPagesFor } from "./settings-pages";
import { settingsTabFrom } from "./settings-tabs";

export interface SettingsSkeletonProps {
  orgId: string;
  /** The address being opened: it marks the open tab. */
  pathname: string;
  /** The open tab's own skeleton, the one its `loading.tsx` draws. */
  children: React.ReactNode;
}

/**
 * A Settings page while the dashboard opens, shaped like the Settings
 * layout: the title, the tab bar with the open tab marked, and the tab's
 * own skeleton under it. A first load draws it before that layout exists.
 * `/v2/me` has not named the viewer yet, so the bar holds the tabs the
 * layout's bar draws until it does: a member's.
 */
export const SettingsSkeleton = ({
  orgId,
  pathname,
  children,
}: SettingsSkeletonProps) => {
  const open = settingsTabFrom(orgId, pathname);
  const pages = settingsPagesFor(false);
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Settings" />
      <SlidingBarSkeleton
        labels={pages.map((entry) => entry.title)}
        current={pages.findIndex((entry) => entry.page === open)}
      />
      {children}
    </div>
  );
};

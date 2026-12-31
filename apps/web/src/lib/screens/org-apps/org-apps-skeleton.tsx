import { SettingsTabSkeleton } from "@/lib/screens/settings/settings-tab-skeleton";
import { OrgAppsListSkeleton } from "./org-apps-list-skeleton";
import { ORG_APPS_LINE } from "./org-app-words";

/** Settings > App config while it loads: its line, then the apps' rows. */
export const OrgAppsSkeleton = () => (
  <SettingsTabSkeleton label="Loading the apps" line={ORG_APPS_LINE}>
    <OrgAppsListSkeleton />
  </SettingsTabSkeleton>
);

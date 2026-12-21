"use client";

import { SettingsLine } from "@/lib/screens/settings/settings-line";
import { useOrgApps } from "@/hooks/use-org-apps";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { OrgAppRow } from "./org-app-row";
import { OrgAppsListSkeleton } from "./org-apps-list-skeleton";
import { ORG_APPS_LINE } from "./org-app-words";

export interface OrgAppsScreenProps {
  orgId: string;
}

/**
 * The apps an organization can bring its own OAuth app for, each saying
 * whose OAuth app its sign-ins use. Who may read it is the API's answer:
 * a person it refuses sees the same picture as for a page that is not
 * there.
 */
export const OrgAppsScreen = ({ orgId }: OrgAppsScreenProps) => {
  const apps = useOrgApps();

  if (apps.isError && isNotYours(apps.error)) return <ScreenNotFound />;

  return (
    <div className="flex flex-col gap-6">
      <SettingsLine>{ORG_APPS_LINE}</SettingsLine>
      {apps.isError ? (
        <ScreenError
          title="Could not load the apps"
          requestId={requestIdOf(apps.error)}
          onRetry={() => void apps.refetch()}
          retrying={apps.isFetching}
        />
      ) : apps.data === undefined ? (
        <div aria-busy="true">
          <span className="sr-only">Loading the apps</span>
          <OrgAppsListSkeleton />
        </div>
      ) : apps.data.length === 0 ? (
        <p className="bg-card text-muted-foreground rounded-lg border px-4 py-6 text-sm">
          No app here takes an OAuth app of your own.
        </p>
      ) : (
        <nav aria-label="Apps">
          <ul className="bg-card divide-y overflow-hidden rounded-lg border">
            {apps.data.map((app) => (
              <OrgAppRow key={app.provider} orgId={orgId} app={app} />
            ))}
          </ul>
        </nav>
      )}
    </div>
  );
};

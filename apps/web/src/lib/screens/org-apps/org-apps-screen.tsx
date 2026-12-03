"use client";

import { Skeleton } from "@onecli/ui/components/skeleton";
import { SettingsLine } from "@/lib/screens/settings/settings-line";
import { useOrgApps } from "@/hooks/use-org-apps";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { OrgAppRow } from "./org-app-row";

export interface OrgAppsScreenProps {
  orgId: string;
}

const SKELETON_ROWS = [0, 1, 2, 3];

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
      <SettingsLine>
        When people sign in to an app, OneCLI uses an OAuth app. Use your own
        for any of these.
      </SettingsLine>
      {apps.isError ? (
        <ScreenError
          title="Could not load the apps"
          requestId={requestIdOf(apps.error)}
          onRetry={() => void apps.refetch()}
          retrying={apps.isFetching}
        />
      ) : apps.data === undefined ? (
        <div
          className="bg-card divide-y overflow-hidden rounded-lg border"
          aria-busy="true"
        >
          {SKELETON_ROWS.map((row) => (
            <div key={row} className="px-4 py-3">
              <Skeleton className="h-8 w-full" />
            </div>
          ))}
          <span className="sr-only">Loading the apps</span>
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

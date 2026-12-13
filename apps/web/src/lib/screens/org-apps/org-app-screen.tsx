"use client";

import { Skeleton } from "@onecli/ui/components/skeleton";
import { PageHeader } from "@dashboard/page-header";
import { useOrgApp, useOrgApps } from "@/hooks/use-org-apps";
import { screenPath } from "@/lib/navigation";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ScreenTrail } from "@/lib/screens/screen-trail";
import { OrgAppCard } from "./org-app-card";
import { clientLine } from "./org-app-words";

export interface OrgAppScreenProps {
  orgId: string;
  /** The app's id, from the URL. The API decides whether it is one. */
  provider: string;
  /** Where the API answers, for the callback URL. */
  apiOrigin: string;
}

/**
 * One app's page: whose OAuth app its sign-ins use, and the card for the
 * organization's own. An id that is no app, or a person the API refuses,
 * gets the same picture as a page that is not there.
 */
export const OrgAppScreen = ({
  orgId,
  provider,
  apiOrigin,
}: OrgAppScreenProps) => {
  const apps = useOrgApps();
  const saved = useOrgApp(provider);
  const app = apps.data?.find((each) => each.provider === provider);

  const refused =
    (apps.isError && isNotYours(apps.error)) ||
    (saved.isError && isNotYours(saved.error));
  // The list answered and does not hold this id: it is no such app.
  if (refused || (apps.data !== undefined && app === undefined))
    return <ScreenNotFound />;

  const failed = apps.isError ? apps : saved.isError ? saved : null;

  return (
    <div className="flex flex-col gap-6">
      <ScreenTrail
        // Under the Settings tabs, Apps is selected: the trail starts there.
        steps={[
          { label: "App config", href: screenPath(orgId, "settings/apps") },
          { label: app?.name ?? "App" },
        ]}
      />
      {failed ? (
        <ScreenError
          title="Could not load this app"
          requestId={requestIdOf(failed.error)}
          onRetry={() => {
            if (apps.isError) void apps.refetch();
            if (saved.isError) void saved.refetch();
          }}
          retrying={apps.isFetching || saved.isFetching}
        />
      ) : app === undefined || saved.data === undefined ? (
        <div className="flex flex-col gap-6" aria-busy="true">
          <Skeleton className="h-7 w-48" />
          <Skeleton className="h-72 w-full rounded-lg" />
          <span className="sr-only">Loading this app</span>
        </div>
      ) : (
        <>
          <PageHeader
            title={app.name}
            description={clientLine(
              {
                configured: saved.data.configured,
                enabled: saved.data.enabled,
                hasClientSecret: saved.data.hasClientSecret,
                serverApp: app.serverApp,
              },
              app.name,
            )}
          />
          <OrgAppCard
            // Another app's page starts from that app's own values.
            key={app.provider}
            app={app}
            saved={saved.data}
            apiOrigin={apiOrigin}
          />
        </>
      )}
    </div>
  );
};

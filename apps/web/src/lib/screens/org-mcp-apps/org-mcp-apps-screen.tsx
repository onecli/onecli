"use client";

import { useState } from "react";
import { useMe } from "@/hooks/use-me";
import { useOrgMcpApps, useSetOrgMcpApp } from "@/hooks/use-org-mcp-apps";
import { refusalText } from "@/lib/api/v2-client";
import type { OrgMcpApp } from "@/lib/api/v2-mcp";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { SettingsLine } from "@/lib/screens/settings/settings-line";
import { ADMINS_CHANGE_THESE, MCP_APPS_LINE } from "./mcp-app-words";
import { OrgMcpAppRow } from "./org-mcp-app-row";
import { OrgMcpAppsListSkeleton } from "./org-mcp-apps-list-skeleton";
import { TurnOffMcpAppDialog } from "./turn-off-mcp-app-dialog";

export interface OrgMcpAppsScreenProps {
  orgId: string;
}

/**
 * Settings > MCP: which chat apps may connect to the organization's
 * vaults, one switch an app. Turning one on is done at once. Turning one
 * off asks first, since it ends the connections the app has. Every member
 * may read the switches, and only an admin moves them: for anyone else
 * they are drawn off limits, and the page says why.
 */
export const OrgMcpAppsScreen = ({ orgId }: OrgMcpAppsScreenProps) => {
  const apps = useOrgMcpApps();
  const turnOn = useSetOrgMcpApp();
  const role = useMe().data?.organizations.find(
    (organization) => organization.id === orgId,
  )?.role;
  const canChange = role === "owner" || role === "admin";
  const [turningOff, setTurningOff] = useState<OrgMcpApp | null>(null);
  // While the call runs the switch shows the value asked for, and every
  // switch is disabled so a second flip cannot send a second call. After a
  // refusal it shows the stored value again.
  const turningOn = turnOn.isPending ? turnOn.variables.app.id : null;

  return (
    <div className="flex flex-col gap-6">
      <SettingsLine>{MCP_APPS_LINE}</SettingsLine>
      {apps.isError ? (
        <ScreenError
          title="Could not load the chat apps"
          requestId={requestIdOf(apps.error)}
          onRetry={() => void apps.refetch()}
          retrying={apps.isFetching}
        />
      ) : apps.data === undefined ? (
        <div aria-busy="true">
          <span className="sr-only">Loading the chat apps</span>
          <OrgMcpAppsListSkeleton />
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <ul
            aria-label="Chat apps"
            className="bg-card divide-y overflow-hidden rounded-lg border"
          >
            {apps.data.map((app) => (
              <OrgMcpAppRow
                key={app.id}
                app={app.id === turningOn ? { ...app, allowed: true } : app}
                disabled={!canChange || turnOn.isPending}
                onAllowedChange={(allowed) => {
                  if (allowed) turnOn.mutate({ app, allowed });
                  else setTurningOff(app);
                }}
              />
            ))}
          </ul>
          {role !== undefined && !canChange ? (
            <p className="text-muted-foreground text-sm">
              {ADMINS_CHANGE_THESE}
            </p>
          ) : null}
          {turnOn.isError ? (
            <p role="alert" className="text-destructive text-sm">
              {refusalText(turnOn.error)}
              <RequestIdLine requestId={requestIdOf(turnOn.error)} />
            </p>
          ) : null}
        </div>
      )}
      <TurnOffMcpAppDialog
        app={turningOff}
        onClose={() => setTurningOff(null)}
      />
    </div>
  );
};

import { SettingsTabSkeleton } from "@/lib/screens/settings/settings-tab-skeleton";
import { MCP_APPS_LINE } from "./mcp-app-words";
import { OrgMcpAppsListSkeleton } from "./org-mcp-apps-list-skeleton";

/** Settings > MCP while it loads: its line, then the apps' switches. */
export const OrgMcpAppsSkeleton = () => (
  <SettingsTabSkeleton label="Loading the chat apps" line={MCP_APPS_LINE}>
    <OrgMcpAppsListSkeleton />
  </SettingsTabSkeleton>
);

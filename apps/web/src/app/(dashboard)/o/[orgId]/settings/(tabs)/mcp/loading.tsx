import { OrgMcpAppsSkeleton } from "@/lib/screens/org-mcp-apps/org-mcp-apps-skeleton";

/**
 * Settings > MCP while it loads, in its own picture. Its own boundary,
 * not only the one on `(tabs)`: Next prefetches a page down to a
 * boundary inside it, so this one makes the tab's click instant.
 */
export default function McpLoading() {
  return <OrgMcpAppsSkeleton />;
}

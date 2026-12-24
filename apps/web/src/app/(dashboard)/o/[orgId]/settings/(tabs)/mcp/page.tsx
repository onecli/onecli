import type { Metadata } from "next";
import { OrgMcpAppsScreen } from "@/lib/screens/org-mcp-apps/org-mcp-apps-screen";

export const metadata: Metadata = { title: "MCP" };

interface Props {
  params: Promise<{ orgId: string }>;
}

/** Settings > MCP, on `/v2/org/mcp-apps`. */
export default async function OrgMcpAppsPage({ params }: Props) {
  const { orgId } = await params;
  return <OrgMcpAppsScreen orgId={orgId} />;
}

"use client";

import { API_ORIGIN } from "@/lib/api-fetch";
import { OrgAppScreen } from "@/lib/screens/org-apps/org-app-screen";

export interface OrgAppPageBodyProps {
  orgId: string;
  provider: string;
}

/**
 * Gives the app's screen the one thing only the app knows: where the API
 * answers, which is where an OAuth app has to send people back to.
 */
export const OrgAppPageBody = ({ orgId, provider }: OrgAppPageBodyProps) => (
  <OrgAppScreen orgId={orgId} provider={provider} apiOrigin={API_ORIGIN} />
);

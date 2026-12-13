"use client";

import { OrgAppsScreen } from "@/lib/screens/org-apps/org-apps-screen";

export interface OrgAppsPageBodyProps {
  orgId: string;
}

/** The apps list under its place in Settings. */
export const OrgAppsPageBody = ({ orgId }: OrgAppsPageBodyProps) => (
  <div className="flex flex-col gap-4">
    <OrgAppsScreen orgId={orgId} />
  </div>
);

"use client";

import { OrgGeneralScreen } from "@/lib/screens/org-general/org-general-screen";

export interface OrgGeneralPageBodyProps {
  orgId: string;
}

/** General under its place in Settings. */
export const OrgGeneralPageBody = ({ orgId }: OrgGeneralPageBodyProps) => (
  <div className="flex flex-col gap-4">
    <OrgGeneralScreen orgId={orgId} />
  </div>
);

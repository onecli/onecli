"use client";

import { OrgRulesPage } from "@/lib/screens/org-rules/org-rules-page";

/** The organization's rules under their place in Settings. The rules read
 *  the organization from the URL. */
export const OrgRulesPageBody = () => (
  <div className="flex flex-1 flex-col gap-4">
    <OrgRulesPage />
  </div>
);

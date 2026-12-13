import type { Metadata } from "next";
import { OrgRulesPageBody } from "./_components/org-rules-page-body";

export const metadata: Metadata = { title: "Organization rules" };

/** Settings > Organization > Rules, on `/v2/org/rules`. */
export default function RulesPage() {
  return <OrgRulesPageBody />;
}

import { SettingsTabSkeleton } from "@/lib/screens/settings/settings-tab-skeleton";
import { OrgRulesListSkeleton } from "./org-rules-list-skeleton";
import { RULES_LINE } from "./rule-words";

/** Settings > Rules while it loads: its line, then the rules' rows. */
export const OrgRulesSkeleton = () => (
  <SettingsTabSkeleton label="Loading the rules" line={RULES_LINE}>
    <OrgRulesListSkeleton />
  </SettingsTabSkeleton>
);

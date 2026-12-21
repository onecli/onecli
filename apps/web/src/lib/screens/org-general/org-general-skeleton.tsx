import { orgLogoPresent } from "@private/org-logo";
import { SettingsTabSkeleton } from "@/lib/screens/settings/settings-tab-skeleton";
import { orgGeneralLine } from "./org-general-words";
import { OrgNameCardSkeleton } from "./org-name-card-skeleton";

/** Settings > General while it loads: its line, then the name's card,
 *  both in the owner's words, as most who open this page see them. */
export const OrgGeneralSkeleton = () => (
  <SettingsTabSkeleton
    label="Loading settings"
    line={orgGeneralLine(orgLogoPresent, true)}
  >
    <OrgNameCardSkeleton />
  </SettingsTabSkeleton>
);

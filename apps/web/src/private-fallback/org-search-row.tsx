// `@private/org-search-row` resolves here when this build has no
// `src/private` folder (tsconfig `paths`). A self-hosted dashboard has one
// organization per person: nothing to switch, so the row under the logo is
// the Search box alone.
import { ScreensSearch } from "@/lib/dashboard/screens-shell/screens-search";

export interface OrgSearchRowProps {
  orgId: string;
}

export const OrgSearchRow = ({ orgId }: OrgSearchRowProps) => (
  <ScreensSearch orgId={orgId} />
);

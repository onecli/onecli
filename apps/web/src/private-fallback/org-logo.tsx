// `@private/org-logo` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). A self-hosted dashboard has one organization
// per person and no switcher: nothing draws an organization's logo, so
// General has no Logo card and leaves no hole.

export interface OrgLogoCardProps {
  orgId: string;
  name: string;
  logoUrl: string | null;
  canChange: boolean;
}

export const OrgLogoCard = (props: OrgLogoCardProps): null => {
  void props;
  return null;
};

/** No Logo card: General's line names only the name and deleting it. */
export const orgLogoPresent = false;

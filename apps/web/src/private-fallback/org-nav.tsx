// `@private/org-nav` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). A self-hosted dashboard has no Organization
// section (Team and the plan's row): it is not drawn at all, no heading and no hole.
export interface OrgNavSectionProps {
  orgId: string;
}

export const OrgNavSection = (props: OrgNavSectionProps): null => {
  void props;
  return null;
};

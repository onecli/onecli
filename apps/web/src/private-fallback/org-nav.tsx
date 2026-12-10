// `@private/org-nav` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). A self-hosted dashboard adds no row of its
// own: the Organization section holds Usage alone.
export interface OrgNavRowsProps {
  orgId: string;
}

export const OrgNavRows = (props: OrgNavRowsProps): null => {
  void props;
  return null;
};

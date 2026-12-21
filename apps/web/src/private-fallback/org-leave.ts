// `@private/org-leave` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). A self-hosted dashboard has one organization
// per person, who owns it: there is nobody else's organization to leave, so
// General has no Leave card and leaves no hole.

export interface LeaveOrgCardProps {
  orgId: string;
  orgName: string;
  isOwner: boolean;
}

export const LeaveOrgCard = (props: LeaveOrgCardProps): null => {
  void props;
  return null;
};

// `@private/sharing` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). Each slot takes the props its caller passes and
// renders nothing.
const nothing = <P extends object>(props: P): null => {
  void props;
  return null;
};

export const InviteIcon = (): null => null;
export const WorkspaceShareCard = nothing;
export const WorkspaceShareDialog = nothing;

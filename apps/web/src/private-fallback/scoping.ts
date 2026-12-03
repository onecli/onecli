// `@private/scoping` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). The editor renders nothing.
export const ScopeFields = <P extends object>(props: P): null => {
  void props;
  return null;
};

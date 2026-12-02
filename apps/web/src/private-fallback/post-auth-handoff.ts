// `@private/post-auth-handoff` resolves here when this build has no
// `src/private` folder (tsconfig `paths`). One person uses the instance, so
// no page parks a hand-off for the sign-in to resume.
export interface ParkedHandoff {
  sessionUrl: string;
  target: string;
  clear: () => void;
}

export const takeParkedHandoff = (
  opts: { ownJoin?: boolean } = {},
): ParkedHandoff | null => {
  void opts;
  return null;
};

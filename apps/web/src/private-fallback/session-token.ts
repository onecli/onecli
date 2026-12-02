// `@private/session-token` resolves here when this build has no
// `src/private` folder (tsconfig `paths`). There is no bearer token: the
// session cookie authenticates.
export const getSessionToken = async (): Promise<string | undefined> =>
  undefined;

import type { ApiHooks } from "@onecli/api/hooks";

// `@private/server` resolves here when this build has no `src/private` folder
// (tsconfig `paths`). It adds nothing to the shared API.
export const apiHooks: ApiHooks = {};

/** No sign-in through an organization: nothing to join. */
export const joinSignInOrganization = async (
  session: unknown,
  user: unknown,
): Promise<void> => {
  void session;
  void user;
};

/** No product events in this build: a new account is told to nobody. */
export const recordSignup = (signup: {
  personId: string;
  at: Date;
  identityProviders: readonly string[];
  hasVault: boolean;
}): void => {
  void signup;
};

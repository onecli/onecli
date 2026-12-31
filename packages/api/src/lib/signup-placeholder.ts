import type { Prisma } from "@onecli/db";

/**
 * The placeholder person of an agent's sign-up: the owner on paper of an
 * unclaimed account, until a person claims and the account is deleted
 * (`services/agent-signup-service.ts`). Nobody can sign in as one. It has
 * no credential and no session, its sign-in id is one no provider issues,
 * and its address is under `.invalid`, which no mail reaches (RFC 2606).
 *
 * It is not a person. Whatever counts people, or asks whether anybody has
 * an account here, puts `notSignupPlaceholder` in its `where`.
 * `signup-placeholder.test.ts` fails on a count of people that forgot.
 */

/** The start of a placeholder's sign-in id, and of no other. */
export const SIGNUP_PLACEHOLDER_AUTH_ID_PREFIX = "signup-";

/** The placeholder person's row for one sign-up. */
export const signupPlaceholder = (signupId: string) => ({
  externalAuthId: `${SIGNUP_PLACEHOLDER_AUTH_ID_PREFIX}${signupId}`,
  email: `signup-${signupId}@unclaimed.invalid`,
  // Names the account's first vault ("Agent's vault"), which the agent
  // reads in `onecli status`.
  name: "Agent",
});

export const isSignupPlaceholder = (externalAuthId: string): boolean =>
  externalAuthId.startsWith(SIGNUP_PLACEHOLDER_AUTH_ID_PREFIX);

/** Every person but the placeholders. */
export const notSignupPlaceholder = {
  NOT: { externalAuthId: { startsWith: SIGNUP_PLACEHOLDER_AUTH_ID_PREFIX } },
} satisfies Prisma.UserWhereInput;

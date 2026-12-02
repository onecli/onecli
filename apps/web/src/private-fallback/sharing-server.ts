import { notFound } from "next/navigation";
import type { ReactElement } from "react";

// `@private/sharing-server` resolves here when this build has no
// `src/private` folder (tsconfig `paths`).

/** This build has no join links: the page is not found. */
export const JoinLinkPage = async (props: {
  searchParams: Promise<{ token?: string }>;
}): Promise<never> => {
  void props;
  notFound();
};

/**
 * No sign-up comes from a link here: a `token` in the sign-up address is
 * ignored, and the visitor signs up as anyone else does.
 */
export const tokenSignUpPage = async (
  token: string,
  googleConfigured: boolean,
): Promise<ReactElement | null> => {
  void token;
  void googleConfigured;
  return null;
};

/** This build has no members piece on the server. */
export const membersServerPresent = false;

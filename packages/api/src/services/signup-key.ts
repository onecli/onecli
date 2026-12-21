import { db } from "@onecli/db";
import {
  NO_ROW_HASH,
  matchCredential,
  parseCredential,
} from "../lib/credentials";
import { identityKeyStanding } from "./identity-auth";
import type { IdentityKeyStanding } from "./identity-auth";

/** What a key that made no sign-up is told on a sign-up's routes. */
export const NO_SIGNUP_MESSAGE = "This key made no sign-up.";

/**
 * A sign-up's own key, as the routes for it (`/v2/signups/me`) read one.
 * Kept apart from the sign-up service, so the route helper loads it
 * without loading the rest.
 *
 * - `works`: an identity's key that checks out (`identityKeyStanding`),
 *   with the sign-up that made it, or `null` for a key that made none.
 * - `paused`: an identity's key whose identity is paused, as everywhere.
 * - `replacing`: a key whose own row went with the unclaimed account,
 *   because the person who claimed picked the other kind. It matches the
 *   copy of its id and hash on the sign-up's row, and only while that
 *   sign-up waits for it to fetch its replacement. It reads the sign-up
 *   and fetches the new key, and nothing else: no other route takes it.
 *
 * `null` for everything else, and all of it reads the same from outside.
 */
export type SignupKeyStanding =
  | (Extract<IdentityKeyStanding, { is: "works" }> & {
      signupId: string | null;
    })
  | Extract<IdentityKeyStanding, { is: "paused" }>
  | { is: "replacing"; signupId: string; organizationId: string };

export const signupKeyStanding = async (
  token: string,
  now: Date = new Date(),
): Promise<SignupKeyStanding | null> => {
  const parsed = parseCredential(token);
  if (!parsed || parsed.kind === "legacy") return null;
  const standing = await identityKeyStanding(token, now);
  if (standing?.is === "paused") return standing;
  const row = await db.signup.findUnique({
    where: { keyTokenId: parsed.tokenId },
    select: {
      id: true,
      keySecretHash: true,
      replaceKeyId: true,
      claimedOrganizationId: true,
      expiresAt: true,
    },
  });
  if (standing) return { ...standing, signupId: row?.id ?? null };
  // Compared for an id no sign-up has too, so a guess at an id costs the
  // same as a guess at a secret.
  const match = matchCredential(token, row?.keySecretHash ?? NO_ROW_HASH);
  if (
    !row ||
    !match ||
    row.replaceKeyId === null ||
    row.claimedOrganizationId === null ||
    row.expiresAt.getTime() <= now.getTime()
  ) {
    return null;
  }
  return {
    is: "replacing",
    signupId: row.id,
    organizationId: row.claimedOrganizationId,
  };
};

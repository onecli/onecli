import type { z } from "zod";
import type {
  ClaimedSignup,
  SignupClaim,
  claimSignupBodySchema,
} from "@onecli/api/lib/openapi/signups";
import { inOrganization } from "./in-organization";
import { V2ApiError, v2Post } from "./v2-client";

export type { ClaimedSignup, SignupClaim };

/** Whose computer the agent said it runs on: the person's (it is claimed
 *  as one of their devices) or its own (a machine of a vault). */
export type SignupComputer = SignupClaim["computer"];

/** What a claim makes of the agent. */
export type ClaimedAs = ClaimedSignup["claimedAs"];

/** One thing an agent asked for: an app of the catalogue, or a host. */
export type AskedService = SignupClaim["services"][number];

/**
 * The person's side of `/v2/signups`: an agent with no account made an
 * unclaimed one and handed its person a link. Look the sign-up up, then
 * claim it into the person's own organization, as one of their devices or
 * as a machine of a vault.
 *
 * The claim token and the code always travel in the body. Neither is ever
 * put in a path, a query or a header, so they are in no address bar,
 * history or access log. No answer here holds a token or a key.
 */

/**
 * What proves a claim: the token of the link the agent handed over, or the
 * code the agent shows, for a person who came by the mailed link.
 */
export type ClaimProof = { claimToken: string } | { code: string };

/**
 * The sign-up a claim link names, before any sign-in. The API marks the
 * link as opened. A claimed sign-up still answers, with who claimed it.
 */
export const lookUp = (claimToken: string): Promise<SignupClaim> =>
  v2Post<SignupClaim>("/signups/lookup", { claimToken });

/** The sign-up bound to the signed-in person's address, by the code their
 *  agent shows. A wrong code is counted by the API. */
export const verify = (code: string): Promise<SignupClaim> =>
  v2Post<SignupClaim>("/signups/verify", { code });

/** What the person chose on the confirm step: what the agent becomes, the
 *  vault it works in, a machine's name, and whether a device manages. */
export type ClaimChoice = Omit<
  z.input<typeof claimSignupBodySchema>,
  "claimToken" | "code"
>;

/** The vault the agent works in: one of the person's, or a new one named
 *  after the agent. */
export type ClaimVault = ClaimChoice["vault"];

/**
 * A claim refused because the sign-up is bound to another address than the
 * one signed in, or to one the sign-in never confirmed. Its words name the
 * sign-up's own address. Any other 403 (a machine on a vault the person
 * does not manage) keeps the API's words.
 */
export const isBoundElsewhere = (error: unknown): boolean =>
  error instanceof V2ApiError &&
  error.status === 403 &&
  error.details.some(
    (detail) => detail.field === "email" && detail.issue === "bound_elsewhere",
  );

/**
 * Claims a sign-up into the organization the person picked. The page has
 * no organization in its URL, so the call names it (`inOrganization`,
 * which refuses an empty one).
 */
export const claim = (
  id: string,
  proof: ClaimProof,
  choice: ClaimChoice,
  organizationId: string,
): Promise<ClaimedSignup> =>
  v2Post<ClaimedSignup>(
    `/signups/${encodeURIComponent(id)}/claim`,
    { ...proof, ...choice },
    inOrganization(organizationId),
  );

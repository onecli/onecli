import type { Prisma } from "@onecli/db";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_STATUS,
  writeAuditRowOrThrow,
} from "../services/audit-service";
import type {
  IdentityDecision,
  RowIdentityDecision,
} from "../services/user-identity-service";
import type { SessionUser } from "../providers/types";
import type { EmailVouch } from "../hooks";

// Re-exported for consumers outside the package, which import this module via
// the exported "@onecli/api/lib/*" path.
export { IDENTITY_CONFLICT_ERROR } from "../routes/auth-session";

let emailVouch: EmailVouch | null = null;

/**
 * The build's extra proof of a session's email (`ApiHooks.emailVouch`),
 * installed by `ensureEditionDefaults`. `null` (the default): no extra proof.
 */
export const initEmailVouch = (vouch: EmailVouch | null): void => {
  emailVouch = vouch;
};

/**
 * Whether a session proved it owns its email:
 *   1. a verified email claim (native email-OTP),
 *   2. a Google-federated session (Google is itself the email verifier; the
 *      pool's Google IdP didn't always map `email_verified`, and existing
 *      federated profiles only pick the attribute up at their next
 *      INTERACTIVE sign-in, so Google sessions can carry a false claim
 *      indefinitely), or
 *   3. the build's extra proof (`ApiHooks.emailVouch`), when it has one.
 *
 * A session only carries its email: a provider may let a person change the
 * one on their account before they confirm it. So whatever is decided by a
 * person's email asks this first.
 */
export const sessionProvesEmail = async (
  session: SessionUser,
): Promise<boolean> =>
  session.emailVerified === true ||
  session.federatedProvider === "Google" ||
  // Cheapest arms first: the build's proof may cost DB lookups.
  (emailVouch !== null && (await emailVouch(session)));

/**
 * Whether the account's sign-in identity changed after this session signed in.
 * After a merge or a relink, a token minted earlier (for example a deleted
 * duplicate profile's ID token, valid up to 1h) must not re-point the account
 * back: the newest sign-in owns it. This function is the only writer of
 * successful AUTH audit rows, and it writes each in the transaction of its
 * re-point, so a re-point always leaves one. No metadata filter is needed.
 */
const signedInBeforeIdentityChange = async (
  tx: Prisma.TransactionClient,
  userId: string,
  authenticatedAt: Date,
): Promise<boolean> =>
  (await tx.auditLog.findFirst({
    where: {
      userId,
      resource: AUDIT_RESOURCES.AUTH,
      status: AUDIT_STATUS.SUCCESS,
      createdAt: { gt: authenticatedAt },
    },
    select: { id: true },
  })) !== null;

/**
 * Identity-linking policy (an `IdentityDecider`): a session may re-point an
 * existing user's `externalAuthId` only when it PROVED ownership of the email
 * (`sessionProvesEmail`) and signed in after the account's last identity
 * change. Sessions with no `authenticatedAt` (self-host, other providers)
 * skip the second check.
 *
 * The email proof depends on the session alone, so it is read before the
 * row is locked (the build's proof may read the database). The stale check
 * reads the row's audit, so it runs on the locked row.
 *
 * Everything else is rejected. Both outcomes are audited in `tx`, fail
 * closed (the sub values are identifiers, kept for forensics): a link
 * commits only with its row, which the next decision's stale check reads.
 * This is the guard that turns "any IdP asserting your email" from a silent
 * account takeover into a 409.
 */
export const resolveIdentityConflict = async (
  session: SessionUser,
): Promise<RowIdentityDecision> => {
  const provesEmail = await sessionProvesEmail(session);
  return async (existing, tx) => {
    const stale =
      session.authenticatedAt != null &&
      (await signedInBeforeIdentityChange(
        tx,
        existing.id,
        session.authenticatedAt,
      ));
    const decision: IdentityDecision =
      !stale && provesEmail ? "link" : "reject";

    await writeAuditRowOrThrow(tx, {
      userId: existing.id,
      userEmail: existing.email,
      action: AUDIT_ACTIONS.UPDATE,
      resource: AUDIT_RESOURCES.AUTH,
      status: decision === "link" ? AUDIT_STATUS.SUCCESS : AUDIT_STATUS.FAILURE,
      metadata: {
        decision,
        federatedProvider: session.federatedProvider ?? null,
        identityProviders: session.identityProviders ?? null,
        emailVerified: session.emailVerified ?? null,
        sessionSub: session.id,
        previousExternalAuthId: existing.externalAuthId,
        ...(stale ? { reason: "signed-in-before-identity-change" } : {}),
      },
    });

    return decision;
  };
};

import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_STATUS,
  recordAuditEvent,
} from "../services/audit-service";
import type { ExistingIdentity } from "../routes/auth-session";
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
 * Identity-linking policy: a session may re-point an existing user's
 * `externalAuthId` only when it PROVED ownership of the email
 * (`sessionProvesEmail`).
 *
 * Everything else is rejected. Both outcomes are audited (the sub values are
 * identifiers, kept for forensics): this is the guard that turns "any IdP
 * asserting your email" from a silent account takeover into a 409.
 */
export const resolveIdentityConflict = async (
  existing: ExistingIdentity,
  session: SessionUser,
): Promise<"link" | "reject"> => {
  const emailProven = await sessionProvesEmail(session);
  const decision: "link" | "reject" = emailProven ? "link" : "reject";

  await recordAuditEvent({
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
    },
  });

  return decision;
};

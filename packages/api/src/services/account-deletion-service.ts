import { db } from "@onecli/db";
import { logger } from "../lib/logger";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import type { SessionUserContext } from "../middleware/auth/session";
import { releaseAuthoredRows } from "./account-deletion-rows";
import { endSessionsOfUserInTx } from "./agent-session-end";
import { ServiceError } from "./errors";
import { dropPrincipalFromPolicyInTx } from "./policy-service";
import { findDeletableWorkspaces, removeMember } from "./team-service";
import { deleteOrganization } from "./organization-lifecycle";

const log = logger.child({ component: "account-deletion" });

/**
 * What deleting the account does to ONE of the user's organizations.
 *
 *   - `delete`: the user is the only member, so the organization and every
 *     workspace in it go with the account.
 *   - `leave`: someone else is in the org, so the user just leaves it; only
 *     the workspaces they made and nobody else is on are deleted (the same set the leave-org
 *     dialog acknowledges).
 *   - `blocked`: the user is an owner and other members exist. Destroying a
 *     shared organization from a personal account page is not offered — they
 *     transfer ownership or remove the members first.
 *
 * Also the wire shape of `GET /v1/user/deletion-impact`.
 */
export interface AccountDeletionOrgImpact {
  organizationId: string;
  name: string;
  outcome: "delete" | "leave" | "blocked";
  otherMemberCount: number;
  /** Workspaces permanently deleted by this outcome (empty when blocked). */
  workspaces: { id: string; name: string | null }[];
}

/**
 * The per-organization consequences of deleting `userId`'s account — the
 * list the delete-account dialog acknowledges, and the decision
 * `deleteAccount` re-derives before destroying anything.
 *
 * Leaving and deleting organizations are the free lifecycle. A build may
 * still refuse a delete through its organization hooks, and that refusal
 * surfaces here unchanged.
 */
export const planAccountDeletion = async (
  userId: string,
): Promise<AccountDeletionOrgImpact[]> => {
  const memberships = await db.organizationMember.findMany({
    where: { userId },
    select: {
      role: true,
      organization: {
        select: {
          id: true,
          name: true,
          members: {
            where: { userId: { not: userId } },
            select: { userId: true },
          },
          workspaces: {
            select: { id: true, name: true },
            orderBy: { createdAt: "asc" },
          },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  const impacts: AccountDeletionOrgImpact[] = [];
  for (const { role, organization: org } of memberships) {
    const otherMemberCount = org.members.length;
    if (role === "owner") {
      impacts.push({
        organizationId: org.id,
        name: org.name,
        otherMemberCount,
        outcome: otherMemberCount === 0 ? "delete" : "blocked",
        workspaces: otherMemberCount === 0 ? org.workspaces : [],
      });
      continue;
    }
    const sole = await findDeletableWorkspaces(org.id, userId);
    impacts.push({
      organizationId: org.id,
      name: org.name,
      otherMemberCount,
      outcome: "leave",
      workspaces: sole.map(({ id, name }) => ({ id, name })),
    });
  }
  return impacts;
};

/**
 * Delete the user's account, tearing down their organizations on the way out
 * per `planAccountDeletion`. A user is never stuck: the old precondition
 * ("leave every org first") could not be satisfied on self-host, where a user
 * with no org is handed a fresh one on the next session sync.
 *
 * Order matters. Leaves run before deletes: a delete can be refused by the
 * build's organization hooks (`beforeDeleteOrganization`), and it must fail before
 * any organization is destroyed, not between two of them. A blocked org
 * refuses the whole deletion up front, before anything is touched.
 *
 * Not one transaction — `deleteOrganization` and `removeMember` each run
 * their own bounded transactions (request logs make an org-wide one
 * unbounded). A mid-way failure leaves a partially-departed user whose row
 * is intact, and every step is idempotent, so the retry finishes the job.
 */
export const deleteAccount = async ({
  userId,
  userEmail,
}: SessionUserContext): Promise<void> => {
  const impacts = await planAccountDeletion(userId);
  const blocked = impacts.filter((i) => i.outcome === "blocked");
  if (blocked.length > 0) {
    throw new ServiceError(
      "CONFLICT",
      `You own ${blocked.map((b) => `"${b.name}"`).join(", ")} with other members. Transfer ownership or remove them before deleting your account.`,
    );
  }

  for (const impact of impacts.filter((i) => i.outcome === "leave")) {
    // Voluntary departure — never disable the leaver's own login (they are
    // about to delete it themselves). No audit row of theirs: every row this
    // user authored is deleted with the account below (the FK is RESTRICT),
    // so one written here would not survive the request. The system rows of
    // their computers and of the sessions that end here name no person, and
    // stay. The org's gateway cache is still flushed, exactly as `withAudit`
    // would have done.
    await removeMember(impact.organizationId, userId, {
      revokeIdentity: false,
    });
    flushGatewayCache({ organizationId: impact.organizationId });
    log.info(
      { userId, organizationId: impact.organizationId },
      "left organization for account deletion",
    );
  }

  for (const impact of impacts.filter((i) => i.outcome === "delete")) {
    await deleteOrganization(impact.organizationId, userId);
    log.info(
      { userId, organizationId: impact.organizationId },
      "deleted sole-member organization for account deletion",
    );
  }

  // Workspaces the user created in organizations they LEFT survive with no
  // creator (the column is nullable; the FK has no ON DELETE action).
  await db.workspace.updateMany({
    where: { createdByUserId: userId },
    data: { createdByUserId: null },
  });

  await releaseAuthoredRows(userId);

  // The per-user rows that die WITH the user, in one transaction with the
  // row: the survey, and every audit row the user authored (RESTRICT, which
  // is also why the departures above write none).
  // The identity rows (`sessions`, `accounts`, SSH keys, …) cascade. So do
  // the user's policy identities, which is why the rules naming only this
  // user go first: left identity-less, they would apply to every user of the
  // orgs the user left above.
  const { policyOrgIds, sessionVaultIds } = await db.$transaction(
    async (tx) => {
      // The agent sessions this person started end with the account.
      const sessionVaultIds = await endSessionsOfUserInTx(
        tx,
        userId,
        new Date(),
      );
      await tx.onboardingSurvey.deleteMany({ where: { userId } });
      await tx.auditLog.deleteMany({ where: { userId } });
      const policyOrgIds = await dropPrincipalFromPolicyInTx(tx, {
        kind: "user",
        id: userId,
      });
      await tx.user.delete({ where: { id: userId } });
      return { policyOrgIds, sessionVaultIds };
    },
  );
  sessionVaultIds.forEach((workspaceId) => {
    flushGatewayCache({ workspaceId });
  });
  policyOrgIds.forEach((organizationId) => {
    flushGatewayCache({ organizationId });
  });

  log.info({ userId, userEmail }, "user account deleted");
};

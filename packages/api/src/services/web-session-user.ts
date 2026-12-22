import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { activeMembershipWhere } from "./organization-service";

/**
 * The dashboard's server-side session reads (apps/web
 * `lib/server/resolve-user.ts`), kept here so the web app holds no
 * database client. Each function is one query, unchanged from where it
 * lived. The decisions (identity conflicts, the sign-in organization, the
 * session enforcer, which workspace a header may name) stay in the caller.
 *
 * Every read is fenced by the caller's own ids: a user by their external
 * auth id or email, a workspace only inside organizations the caller is an
 * active member of, a membership by (organization, user).
 */

const sessionUserSelect = {
  id: true,
  email: true,
  organizationMemberships: {
    // Suspended memberships are invisible to the session: the org drops out
    // of the member list, so every downstream access check denies.
    where: activeMembershipWhere,
    select: { organizationId: true },
    orderBy: { createdAt: "asc" as const },
  },
} satisfies Prisma.UserSelect;

/** A signed-in user with their active memberships, oldest first. */
export const findSessionUserByExternalId = (externalAuthId: string) =>
  db.user.findUnique({
    where: { externalAuthId },
    select: sessionUserSelect,
  });

/** The same, by the row id (after a first sign-in made the row). */
export const findSessionUserById = (id: string) =>
  db.user.findUnique({ where: { id }, select: sessionUserSelect });

/** Who holds this email, to tell a relink from a new account. */
export const findUserIdentityByEmail = (email: string) =>
  db.user.findUnique({
    where: { email },
    select: { id: true, email: true, externalAuthId: true },
  });

/** The first sign-in's row: made, or linked to this identity. */
export const upsertSessionUser = (session: {
  id: string;
  email: string;
  name?: string;
}) =>
  db.user.upsert({
    where: { email: session.email },
    create: {
      externalAuthId: session.id,
      email: session.email,
      name: session.name,
      lastLoginAt: new Date(),
    },
    update: {
      externalAuthId: session.id,
      lastLoginAt: new Date(),
    },
    select: { id: true, email: true, name: true },
  });

/** A workspace, only when it sits in one of these organizations. */
export const findWorkspaceInOrgs = (
  workspaceId: string,
  organizationIds: string[],
) =>
  db.workspace.findFirst({
    where: { id: workspaceId, organizationId: { in: organizationIds } },
    select: { id: true, organizationId: true },
  });

/** The caller's role and status in one organization, or null. */
export const findMembershipRole = (organizationId: string, userId: string) =>
  db.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { role: true, status: true },
  });

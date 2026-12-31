import { db, Prisma } from "@onecli/db";
import { bootstrapOrganization, validateOrgName } from "./organization-service";
import { markOnboardingCompleteForUser } from "./onboarding-service";
import { deleteWorkspace } from "./workspace-service";
import { ServiceError } from "./errors";
import { logger } from "../lib/logger";
import { getProductEvents } from "../providers/hooks/product-events";
import { getOrganizationHooks } from "../providers/hooks/organization-hooks";
import { deleteOrganizationPeopleRows } from "./organization-people-rows";

const log = logger.child({ component: "organization" });

/** The shared rule: at most one organization a person owns. */
const assertWithinOwnedCap = async (userId: string): Promise<void> => {
  const cap = 1;
  const owned = await db.organizationMember.count({
    where: { userId, role: "owner" },
  });
  if (owned >= cap) {
    throw new ServiceError(
      "FORBIDDEN",
      `This deployment allows ${cap} organization${cap === 1 ? "" : "s"} per user (${owned}/${cap} used).`,
    );
  }
};

/** Throws a `ServiceError` when `userId` may not create another organization. */
export const assertCanCreateOrganization = async (
  userId: string,
): Promise<void> => {
  const hooks = getOrganizationHooks();
  if (hooks) return hooks.assertCanCreateOrganization(userId);
  return assertWithinOwnedCap(userId);
};

/** Whether the user may create another organization (the assert as a read). */
export const canCreateOrganization = async (
  userId: string,
): Promise<boolean> => {
  try {
    await assertCanCreateOrganization(userId);
    return true;
  } catch (err) {
    // Only a ServiceError means "capped" — an infra failure (db down, etc.)
    // must propagate, not read as "not allowed".
    if (err instanceof ServiceError) return false;
    throw err;
  }
};

/**
 * User-initiated org creation (the "New organization" flow). Enforces the
 * cap, then delegates to the shared bootstrap. The first-login auto-provision
 * paths call `bootstrapOrganization` directly and stay exempt, so a user is
 * never blocked from getting their initial org.
 */
export const createOrganization = async (
  userId: string,
  userEmail: string,
  displayName?: string,
) => {
  await assertCanCreateOrganization(userId);
  try {
    const made = await bootstrapOrganization(userId, userEmail, displayName);
    getProductEvents().vaultCreated({
      userId,
      vaultId: made.workspace.id,
      origin: "organization",
    });
    return made;
  } catch (err) {
    // The org slug is `slugify(name)-<userId prefix>`, so a unique-constraint
    // violation on a freshly-created org can only be the `slug` — i.e. this user
    // already owns an org whose name derives the same slug. Translate it into a
    // friendly 409 instead of leaking the raw Prisma error to the toast.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      throw new ServiceError(
        "CONFLICT",
        displayName
          ? `You already have an organization named "${displayName}". Please choose a different name.`
          : "You already have an organization with this name. Please choose a different name.",
      );
    }
    throw err;
  }
};

/**
 * Delete an organization's non-workspace children and the org row, inside an
 * existing transaction. Precondition: the org's WORKSPACES are already deleted (the
 * workspace-deletion strategy differs per caller, so it stays with the caller).
 * Idempotent — every step is a `deleteMany`; the final `organization.delete` runs
 * on a still-present org.
 *
 * Single source of truth for "what is an org's children", used by
 * `deleteOrganization`.
 */
export const deleteOrganizationContent = async (
  organizationId: string,
  tx: Parameters<Parameters<typeof db.$transaction>[0]>[0],
) => {
  await tx.auditLog.deleteMany({ where: { organizationId } });
  await tx.secret.deleteMany({ where: { organizationId } });
  await tx.appConfig.deleteMany({ where: { organizationId } });
  await tx.appConnection.deleteMany({ where: { organizationId } });
  await deleteOrganizationPeopleRows(tx, organizationId);
  await tx.organizationMember.deleteMany({ where: { organizationId } });
  await tx.organization.delete({ where: { id: organizationId } });
};

export const deleteOrganization = async (
  organizationId: string,
  userId: string,
) => {
  const membership = await db.organizationMember.findUnique({
    where: {
      organizationId_userId: { organizationId, userId },
    },
    select: { role: true, status: true },
  });
  if (
    !membership ||
    membership.status === "suspended" ||
    membership.role !== "owner"
  ) {
    throw new ServiceError(
      "FORBIDDEN",
      "Only the organization owner can delete it",
    );
  }

  // What the edition must do first (and may refuse). Errors propagate: the
  // org must not go while that clean-up may be unfinished.
  await getOrganizationHooks()?.beforeDeleteOrganization({
    organizationId,
    userId,
  });

  const org = await db.organization.findUniqueOrThrow({
    where: { id: organizationId },
    select: { id: true, name: true, workspaces: { select: { id: true } } },
  });

  // Workspaces first, each in its own bounded transaction (request_logs aren't
  // pruned, so a single org-wide tx could be huge). Re-querying org.workspaces on
  // every call makes this loop idempotent on retry.
  for (const workspace of org.workspaces) {
    await deleteWorkspace(workspace.id);
  }

  // The workspace loop above flushed each workspace from the gateway's
  // cache before deleting it, and the cache holds nothing of an organization
  // outside its workspaces.
  await db.$transaction((tx) => deleteOrganizationContent(organizationId, tx));

  log.info(
    { organizationId, orgName: org.name, userId },
    "organization deleted",
  );
};

/**
 * A person makes an organization of their own (`POST /v2/organizations`):
 * the cap, the bootstrap (org, its first vault, the owner's membership), and
 * the person's first-run steps marked done, as the old create form did. The
 * answer names the new organization and its first vault.
 */
export const createOwnOrganization = async (
  userId: string,
  userEmail: string,
  name: string,
) => {
  const { organization, workspace } = await createOrganization(
    userId,
    userEmail,
    validateOrgName(name),
  );
  await markOnboardingCompleteForUser(userId);
  const org = await db.organization.findUniqueOrThrow({
    where: { id: organization.id },
    select: { id: true, name: true, slug: true },
  });
  return { organization: org, vaultId: workspace.id };
};

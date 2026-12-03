import { db } from "@onecli/db";
import { activeMembershipWhere } from "./organization-service";
import { organizationLogoUrlOrNull } from "./organization-logo-service";

export interface UserOrganization {
  id: string;
  name: string;
  slug: string;
  role: string;
  /** Its logo's public URL, or null when it has none. */
  logoUrl: string | null;
}

/**
 * The organizations a person is an active member of, oldest membership
 * first. A suspended membership is left out. Fenced by `userId` in the
 * query, so only the caller's own memberships are ever read.
 */
export const listUserOrganizations = async (
  userId: string,
): Promise<UserOrganization[]> => {
  const memberships = await db.organizationMember.findMany({
    where: { userId, ...activeMembershipWhere },
    select: {
      role: true,
      organization: {
        select: {
          id: true,
          name: true,
          slug: true,
          // The key alone, never the image.
          logo: { select: { key: true } },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });
  return memberships.map((m) => ({
    id: m.organization.id,
    name: m.organization.name,
    slug: m.organization.slug,
    role: m.role,
    logoUrl: organizationLogoUrlOrNull(m.organization.id, m.organization.logo),
  }));
};

export interface MeUser {
  id: string;
  email: string;
  name: string | null;
  /** Whether the person signs in with a password (a credential account row
   *  exists). A fact about the caller, never the credential itself. */
  signsInWithEmail: boolean;
}

/** The caller's own id, email, name and whether they have a password.
 *  Nothing else from the user row. */
export const getMeUser = async (userId: string): Promise<MeUser | null> => {
  const [user, credentials] = await Promise.all([
    db.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true },
    }),
    db.account.count({ where: { userId, providerId: "credential" } }),
  ]);
  return user ? { ...user, signsInWithEmail: credentials > 0 } : null;
};

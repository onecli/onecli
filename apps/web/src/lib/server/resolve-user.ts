// Who is calling, for server components, route guards and route handlers.
// Server only: it reads request headers and the database. Not a server
// action: nothing here is callable from the browser.

import "@/lib/init/server";
import { headers } from "next/headers";
import { getServerSession } from "@/lib/auth/server";
import {
  findUserDefaultWorkspace,
  ensureUserOrganization,
} from "@onecli/api/services/organization-service";
import { requireStanding } from "@onecli/api/services/authorization-service";
import { canUseVault } from "@onecli/api/providers/access-check";
import {
  IDENTITY_CONFLICT_ERROR,
  resolveIdentityConflict,
} from "@onecli/api/lib/identity-conflict";
import { getSessionEnforcer } from "@onecli/api/providers";
import {
  findMembershipRole,
  findSessionUserByExternalId,
  findSessionUserById,
  findWorkspaceInOrgs,
} from "@onecli/api/services/web-session-user";
import { syncSessionUserRow } from "@onecli/api/services/user-identity-service";
import { joinSignInOrganization, recordSignup } from "@private/server";

export interface UserContext {
  userId: string;
  userEmail: string;
  organizationId: string;
  workspaceId: string;
}

export interface OrgContext {
  userId: string;
  userEmail: string;
  organizationId: string;
}

export interface OrgContextWithRole extends OrgContext {
  role: string;
}

const resolveAuthenticatedUser = async () => {
  const session = await getServerSession();
  if (!session) throw new Error("Not authenticated");

  let user = await findSessionUserByExternalId(session.id);
  // Set when this request's write made the person's row: a sign-up, told
  // below once the session passed the build's policy.
  let signup: { at: Date; hasVault: boolean } | null = null;

  if (!user && session.email) {
    const synced = await syncSessionUserRow(
      { ...session, email: session.email },
      resolveIdentityConflict,
    );
    if (synced === "conflict") throw new Error(IDENTITY_CONFLICT_ERROR);
    const { user: dbUser, firstSignIn, madeRow } = synced;

    // Mirror the /v1/auth/session ordering: the sign-in organization's
    // membership is granted before the default-workspace check so a
    // just-joined org satisfies it and the personal-org bootstrap below
    // self-skips.
    await joinSignInOrganization(session, dbUser);

    // A vault of their own: one they made, in another tab or just now.
    // Someone who joined an organization has none.
    let hasVault = false;
    if (firstSignIn) {
      const defaultWorkspace =
        (await findUserDefaultWorkspace(dbUser.id)) ??
        (await ensureUserOrganization(dbUser.id, dbUser.email)).workspace;
      hasVault = defaultWorkspace !== null;
    }
    if (madeRow) signup = { at: dbUser.createdAt, hasVault };

    user = await findSessionUserById(dbUser.id);
  }

  if (!user) throw new Error("User not found");

  // Apply the build's session policy, as /v1/auth/session does. It sits
  // OUTSIDE the slow-path block above, so existing users (found directly by
  // externalAuthId) are covered too. A server component surfaces the message
  // as a thrown error; the login page owns the richer 401 UX.
  const denial = await getSessionEnforcer()?.(session, {
    id: user.id,
    email: user.email,
  });
  if (denial) throw new Error(denial.error);

  // What /v1/auth/session tells through `onUserCreated`: the request that
  // made the row tells the sign-up, once, and only for a session the policy
  // let in. That endpoint finds the row afterwards and tells nothing.
  if (signup) {
    recordSignup({
      personId: session.id,
      identityProviders: session.identityProviders ?? [],
      ...signup,
    });
  }

  if (user.organizationMemberships.length === 0)
    throw new Error("No organization found");

  return user;
};

const resolveWorkspaceFromHeaders = async (
  memberOrgIds: string[],
): Promise<{ organizationId: string; workspaceId: string } | null> => {
  const headerStore = await headers();
  const headerWorkspaceId = headerStore.get("x-workspace-id");
  if (!headerWorkspaceId) return null;

  const workspace = await findWorkspaceInOrgs(headerWorkspaceId, memberOrgIds);

  return workspace
    ? { organizationId: workspace.organizationId, workspaceId: workspace.id }
    : null;
};

export interface ResolveOptions {
  fallbackToDefault?: boolean;
}

export const resolveWorkspaceContext = async (
  options?: ResolveOptions,
): Promise<UserContext> => {
  const [user, headerStore] = await Promise.all([
    resolveAuthenticatedUser(),
    headers(),
  ]);
  const memberOrgIds = user.organizationMemberships.map(
    (m) => m.organizationId,
  );
  const headerWorkspaceId = headerStore.get("x-workspace-id");

  if (headerWorkspaceId) {
    // Workspace access mirrors the API auth middleware (`resolveWorkspaceId`) and the
    // cloud authorization service (`canAccessWorkspace`): a member may target a
    // workspace shared with them (directly or via a
    // group); admins/owners may target any workspace in their org. Bindings are the
    // sole usage gate since step 13b — the creator arm was dropped. Keeping this
    // in lockstep is what lets workspace sharing work for server components, not
    // just API-client calls. (`memberOrgIds` is active-only, so suspension is already
    // handled upstream.)
    const workspace = await findWorkspaceInOrgs(
      headerWorkspaceId,
      memberOrgIds,
    );
    if (workspace && (await canUseVault(user.id, workspace))) {
      return {
        userId: user.id,
        userEmail: user.email,
        organizationId: workspace.organizationId,
        workspaceId: workspace.id,
      };
    }
  }

  if (options?.fallbackToDefault) {
    const defaultWorkspace = await findUserDefaultWorkspace(user.id);
    // `findUserDefaultWorkspace` returns the person's oldest CREATED
    // workspace, and creating one does not by itself let them use it. So the
    // fallback asks the access check, exactly like the header path above.
    // Every create path lets the creator use what they made, so a real
    // onboarding user always passes. A creator who lost that falls through
    // to the error below.
    if (
      defaultWorkspace &&
      memberOrgIds.includes(defaultWorkspace.organizationId) &&
      (await canUseVault(user.id, defaultWorkspace))
    ) {
      return {
        userId: user.id,
        userEmail: user.email,
        organizationId: defaultWorkspace.organizationId,
        workspaceId: defaultWorkspace.id,
      };
    }
  }

  // Distinguish "no header" from "header pointed at a vault this user can't
  // access" — the old message claimed the header was missing in both cases,
  // which made an access-denied look like a plumbing bug.
  throw new Error(
    headerWorkspaceId
      ? "Forbidden: no access to the requested vault"
      : "X-Workspace-Id header is required",
  );
};

export const resolveOrgContext = async (
  options?: ResolveOptions,
): Promise<OrgContext> => {
  const [user, headerStore] = await Promise.all([
    resolveAuthenticatedUser(),
    headers(),
  ]);
  const memberOrgIds = user.organizationMemberships.map(
    (m) => m.organizationId,
  );
  const headerOrgId = headerStore.get("x-organization-id");
  if (headerOrgId && memberOrgIds.includes(headerOrgId)) {
    return {
      userId: user.id,
      userEmail: user.email,
      organizationId: headerOrgId,
    };
  }

  const fromWorkspace = await resolveWorkspaceFromHeaders(memberOrgIds);
  if (fromWorkspace) {
    return {
      userId: user.id,
      userEmail: user.email,
      organizationId: fromWorkspace.organizationId,
    };
  }

  if (options?.fallbackToDefault) {
    const defaultWorkspace = await findUserDefaultWorkspace(user.id);
    if (
      defaultWorkspace &&
      memberOrgIds.includes(defaultWorkspace.organizationId)
    ) {
      return {
        userId: user.id,
        userEmail: user.email,
        organizationId: defaultWorkspace.organizationId,
      };
    }
    // Org context needs membership, not authorship. A member who never
    // created a workspace — directory-provisioned, their seeded workspace since
    // deleted, or their created workspaces living in a younger org — must
    // still resolve; the oldest active membership (memberOrgIds is
    // createdAt-asc) grants nothing the x-organization-id header path
    // wouldn't grant the same member.
    const [oldestMembershipOrgId] = memberOrgIds;
    if (oldestMembershipOrgId) {
      return {
        userId: user.id,
        userEmail: user.email,
        organizationId: oldestMembershipOrgId,
      };
    }
  }

  throw new Error("X-Organization-Id header is required");
};

export const resolveOrgContextWithRole =
  async (): Promise<OrgContextWithRole> => {
    const ctx = await resolveOrgContext();
    const membership = await findMembershipRole(ctx.organizationId, ctx.userId);
    const role =
      membership && membership.status !== "suspended"
        ? membership.role
        : "member";
    return { ...ctx, role };
  };

// Org-admin gate for a server-side read (a route guard, a server component).
// The dashboard has no server actions: its data flows through `/v2`, which
// checks the caller's role itself. A server-side caller that is admin-only
// must check the *role* too, not just membership, exactly like the API auth
// middleware does. requireStanding throws (ServiceError FORBIDDEN) for members
// and non-members, mirroring the API's 403. Drop-in replacement for
// resolveOrgContext in any admin-only caller.
export const requireOrgAdminContext = async (): Promise<OrgContext> => {
  const ctx = await resolveOrgContext();
  await requireStanding(ctx.userId, ctx.organizationId, "admin");
  return ctx;
};

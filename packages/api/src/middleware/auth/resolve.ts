import { db } from "@onecli/db";
import { buildCapability } from "../../lib/build-capabilities";
import { findUsableDefaultWorkspace } from "../../services/default-workspace";
import {
  activeMembershipWhere,
  findUserDefaultWorkspace,
} from "../../services/organization-service";
import { canUseVault } from "../../providers/access-check";

export const resolveUserEmail = async (userId: string): Promise<string> => {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });
  return user?.email ?? "";
};

export const resolveOrganizationIdFromWorkspace = async (
  workspaceId: string,
): Promise<string | null> => {
  const workspace = await db.workspace.findUnique({
    where: { id: workspaceId },
    select: { organizationId: true },
  });
  return workspace?.organizationId ?? null;
};

/**
 * The bare active-membership fence, for callers that already hold an
 * organizationId from a NON-membership source (an API key's own org row).
 * Session paths never need this — their org only resolves through the
 * membership-fenced lookups below.
 */
export const hasActiveMembership = async (
  userId: string,
  organizationId: string,
): Promise<boolean> => {
  const membership = await db.organizationMember.findFirst({
    where: { userId, organizationId, ...activeMembershipWhere },
    select: { userId: true },
  });
  return membership !== null;
};

export const resolveOrganizationId = async (
  request: Request,
  userId: string,
): Promise<string | null> => {
  const headerOrgId = request.headers.get("x-organization-id");
  if (!headerOrgId) return null;

  const membership = await db.organizationMember.findFirst({
    where: { userId, organizationId: headerOrgId, ...activeMembershipWhere },
    select: { organizationId: true },
  });

  return membership?.organizationId ?? null;
};

/**
 * Whether a request may be given a default at all: it names neither a
 * workspace nor an organization, and this is a self-host.
 *
 * Cloud never falls back to a default workspace — the web always names the
 * workspace explicitly (from the URL); onprem keeps the header-less fallback
 * for local flows. Mirrors the gateway's session workspace resolution.
 *
 * An EXPLICIT org scope beats the implicit fallback: an org-scoped call
 * (`x-organization-id`, no workspace) from a multi-org self-host user
 * must resolve the org IT NAMES — the fallback would silently re-scope
 * the request to the first-joined org's workspace, making every other
 * org's pages (and the Slack finish-install bind) read the wrong tenant.
 * The named org is membership-fenced in `resolveOrganizationId`.
 */
export const mayFallBackToDefault = (request: Request): boolean =>
  buildCapability("defaultWorkspaceFallback") &&
  !request.headers.get("x-workspace-id") &&
  !request.headers.get("x-organization-id");

/**
 * The organization of a request that names neither a workspace nor an
 * organization, when the person has no default workspace they can use.
 *
 * Such a request has always been scoped to the organization of the
 * workspace the person created, which is the first organization they are
 * an active member of. That stays: they are still a member there, and a
 * call that needs only the organization keeps working. The workspace is
 * used here only to find that organization. It is never handed to the
 * request, so nothing in it can be read or changed this way.
 */
export const resolveDefaultOrganizationId = async (
  request: Request,
  userId: string,
): Promise<string | null> => {
  if (!mayFallBackToDefault(request)) return null;
  const created = await findUserDefaultWorkspace(userId);
  return created?.organizationId ?? null;
};

export const resolveWorkspaceId = async (
  request: Request,
  userId: string,
): Promise<string | null> => {
  const headerWorkspaceId = request.headers.get("x-workspace-id");
  if (!headerWorkspaceId) {
    if (!mayFallBackToDefault(request)) return null;
    // The fallback is checked like a named workspace is below: a person who
    // was taken off the workspace they created does not reach it by leaving
    // the header out.
    const fallback = await findUsableDefaultWorkspace(userId);
    return fallback?.id ?? null;
  }

  const memberOrgIds = await db.user
    .findUnique({
      where: { id: userId },
      select: {
        organizationMemberships: {
          where: activeMembershipWhere,
          select: { organizationId: true },
        },
      },
    })
    .then((u) => u?.organizationMemberships.map((m) => m.organizationId) ?? []);

  const workspace = await db.workspace.findFirst({
    where: {
      id: headerWorkspaceId,
      organizationId: { in: memberOrgIds },
    },
    select: { id: true, organizationId: true },
  });

  if (!workspace) return null;

  // The access check decides whether this person may use the workspace they
  // named. It also re-reads the membership, so a suspension between the
  // read above and this line still refuses.
  if (!(await canUseVault(userId, workspace))) return null;

  return workspace.id;
};

import { isScreensPath } from "@/lib/navigation";

/**
 * Whether the session belongs to no org: no vault of its own, and (on
 * cloud, which reports it) no membership either. Such a viewer goes to org
 * creation, except on the account's addresses, which stay theirs.
 */
export const isOrgless = (data: Record<string, unknown>): boolean =>
  !data.workspaceId && !data.hasOrg;

export const getDashboardRedirect = (
  data: Record<string, unknown>,
  pathname: string,
): string | null => {
  if (isOrgless(data) && !pathname.startsWith("/account")) {
    return "/create-org";
  }

  // The screens (`/o/<id>`) name their organization like `/org/<id>`
  // does, so a member with no vault stays on them too.
  const isOrgPage =
    pathname.startsWith("/org/") ||
    pathname === "/org" ||
    isScreensPath(pathname);

  if (
    !data.workspaceId &&
    data.hasOrg &&
    !pathname.startsWith("/account") &&
    !isOrgPage
  ) {
    // Send straight to the org index, which forwards to the validated
    // default organization. Returning "/" instead would bounce through
    // the home page's client resolver and cause a visible double redirect.
    return "/org";
  }

  return null;
};

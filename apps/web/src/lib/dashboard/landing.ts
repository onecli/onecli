import { orgHomePath, workspacePath } from "@/lib/navigation";

/**
 * The page a workspace or an org opens on. Both are plain addresses now:
 * the page itself asks `/v2` and turns a non-member away, so there is
 * nothing to look up first. Async so the callers that await it keep their
 * shape.
 */
export const workspaceLanding = (workspaceId: string): Promise<string> =>
  Promise.resolve(workspacePath(workspaceId));

export const orgLanding = (orgId: string): Promise<string> =>
  Promise.resolve(orgHomePath(orgId));

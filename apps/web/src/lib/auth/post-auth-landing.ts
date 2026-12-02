import { workspaceLanding } from "@/lib/dashboard/landing";
import { resolveDefaultHome } from "@/lib/dashboard/default-home";

/**
 * Where a visitor goes the moment sign-in finishes: the session's
 * workspace, or the default org's home picked from `/v2/me`. A failed
 * lookup answers `/org`, which picks the same default once the page loads:
 * sign-in must never strand someone on an error over a convenience.
 */
export const postAuthLanding = async (
  workspaceId: string | undefined,
): Promise<string> => {
  if (workspaceId) return workspaceLanding(workspaceId);
  const home = await resolveDefaultHome().catch(() => "/org");
  return home ?? "/create-org";
};

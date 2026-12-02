import { orgHomePath } from "@/lib/navigation";

/**
 * The page "go to this org" ends on: the org's 3.0 overview. No read here:
 * the overview asks `/v2/me` itself and turns a non-member away, so a
 * foreign org id learns nothing more from this than from typing the URL.
 * Async so the callers that await it keep their shape. The default org
 * (no URL of the visitor's own) is picked in the browser:
 * `lib/dashboard/default-home.ts`.
 */
export const resolveOrgHome = async (orgId: string): Promise<string> =>
  orgHomePath(orgId);

import { vaultLanding } from "@/lib/dashboard/landing";
import { resolveDefaultHome } from "@/lib/dashboard/default-home";

/** What `GET /v1/auth/session` says of the vault a sign-in lands on. The
 *  field keeps the API's name. */
export interface SessionVault {
  workspaceId?: string;
  organizationId?: string;
}

/**
 * Where a visitor goes the moment sign-in finishes: the session's vault,
 * at its own address when the session names its organization too, or the
 * default org's home picked from `/v2/me`. A failed lookup answers `/org`,
 * which picks the same default once the page loads: sign-in must never
 * strand someone on an error over a convenience.
 */
export const postAuthLanding = async ({
  workspaceId: vaultId,
  organizationId,
}: SessionVault): Promise<string> => {
  if (vaultId) return vaultLanding(vaultId, organizationId || undefined);
  const home = await resolveDefaultHome().catch(() => "/org");
  return home ?? "/create-org";
};

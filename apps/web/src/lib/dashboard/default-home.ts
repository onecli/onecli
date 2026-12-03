import { get as getMe } from "@/lib/api/me";
import {
  pickDefaultOrg,
  readDefaultOrgCookie,
} from "@/lib/auth/default-org-client";
import { orgHomePath } from "@/lib/navigation";

/**
 * Where a signed-in visitor with no URL of their own lands, asked in the
 * browser: their default org's home (the last-viewed org while they are
 * still an active member there, else their oldest), from `GET /v2/me`.
 * Null when they belong to no org. A cookie left by another account can
 * never misroute: only orgs in `/v2/me` are candidates.
 */
export const resolveDefaultHome = async (): Promise<string | null> => {
  const me = await getMe();
  const org = pickDefaultOrg(me.organizations, readDefaultOrgCookie());
  return org ? orgHomePath(org.id) : null;
};

import { DEFAULT_ORG_COOKIE } from "@/lib/navigation";
import type { Me } from "@/lib/api/me";

/**
 * The person's default organization, picked in the browser from `/v2/me`.
 *
 * The last-viewed org (the cookie) wins only while the person is still an
 * active member there: `/v2/me` lists active memberships only, so a cookie
 * left by another account, or naming an org the person left or was
 * suspended from, can never misroute. Otherwise the oldest membership.
 * Null with no active membership.
 *
 * The cookie only chooses between orgs the API already says are the
 * person's. It grants nothing: every page re-checks its own org.
 */
export const pickDefaultOrg = (
  organizations: Me["organizations"],
  cookieOrgId: string | undefined,
): Me["organizations"][number] | null =>
  organizations.find((o) => o.id === cookieOrgId) ?? organizations[0] ?? null;

const ONE_YEAR = 60 * 60 * 24 * 365;

/** The cookie's value, or undefined (also on the server, with no document). */
export const readDefaultOrgCookie = (): string | undefined => {
  if (typeof document === "undefined") return undefined;
  const pair = document.cookie
    .split("; ")
    .find((c) => c.startsWith(`${DEFAULT_ORG_COOKIE}=`));
  const value = pair?.slice(DEFAULT_ORG_COOKIE.length + 1);
  return value ? decodeURIComponent(value) : undefined;
};

export const writeDefaultOrgCookie = (orgId: string): void => {
  document.cookie = `${DEFAULT_ORG_COOKIE}=${encodeURIComponent(orgId)};path=/;max-age=${ONE_YEAR};samesite=lax`;
};

export const clearDefaultOrgCookie = (): void => {
  document.cookie = `${DEFAULT_ORG_COOKIE}=;path=/;max-age=0;samesite=lax`;
};

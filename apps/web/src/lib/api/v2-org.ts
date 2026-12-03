import type {
  CreatedOrganization,
  Organization,
} from "@onecli/api/lib/openapi/org";
import type { OrganizationLogo } from "@onecli/api/lib/openapi/org-logo";
import { apiUpload } from "@/lib/api-fetch";
import { v2Delete, v2Patch, v2Post, v2Refusal } from "./v2-client";

export type { CreatedOrganization, Organization, OrganizationLogo };

/**
 * `/v2/org`: the organization a call is scoped to, renamed or deleted by
 * its owner. The organization is the one named in `X-Organization-Id`,
 * set here from the caller's own `orgId` so the call acts on exactly the
 * organization the screen shows. The API checks the caller is its owner.
 */
const scopeHeaders = (orgId: string) => ({
  "X-Organization-Id": orgId,
  "X-Workspace-Id": "",
});

const scoped = (orgId: string): RequestInit => ({
  headers: scopeHeaders(orgId),
});

export const rename = (orgId: string, name: string) =>
  v2Patch<Organization>("/org", { name }, scoped(orgId));

export const remove = (orgId: string) => v2Delete("/org", scoped(orgId));

/**
 * `PUT /v2/org/logo`: the image itself as the body (the repo sends no
 * multipart). The API tells the format by its bytes; the Content-Type sent
 * here is the file's own and only advisory.
 */
export const setLogo = async (
  orgId: string,
  file: Blob,
): Promise<OrganizationLogo> => {
  const res = await apiUpload("/v2/org/logo", file, {
    contentType: file.type,
    headers: scopeHeaders(orgId),
  });
  if (!res.ok) throw await v2Refusal(res);
  return res.json();
};

/** `DELETE /v2/org/logo`: back to the initials. */
export const removeLogo = (orgId: string) =>
  v2Delete("/org/logo", scoped(orgId));

/**
 * `POST /v2/organizations`: make an organization you own. A session-only
 * route that reads the person alone, so whatever scope the page's URL
 * adds is not used.
 */
export const create = (name: string) =>
  v2Post<CreatedOrganization>("/organizations", { name });

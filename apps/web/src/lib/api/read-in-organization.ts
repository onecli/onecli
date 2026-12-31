import { inOrganization } from "./in-organization";
import { v2Get } from "./v2-client";

/**
 * One `/v2` read in the organization the caller names, for a page whose
 * address names none. Null when the API will not answer.
 *
 * `inOrganization` is called before the `try`: an empty id throws out of
 * the read, and the lookup ends as not found, where a caught throw would
 * read as "the API did not answer".
 */
export const readInOrganization = async <T>(
  path: string,
  organizationId: string,
): Promise<T | null> => {
  const scope = inOrganization(organizationId);
  try {
    return await v2Get<T>(path, scope);
  } catch {
    return null;
  }
};

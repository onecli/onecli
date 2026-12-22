import { inOrganization } from "./in-organization";
import type { App } from "./v2-apps";
import { v2Page, type V2Page } from "./v2-client";
import type { Service } from "./v2-services";
import type { Vault } from "./v2-vaults";

/**
 * What a pick of a vault reads (the claim page, a connect link's pick).
 * The page has no organization in its URL, so each call names the one
 * the person picked (`inOrganization`, which refuses an empty one).
 */

/** The most vaults one page of the API holds. */
const VAULT_PICK_LIMIT = 100;

/** How many of a vault's services the page shows as logos. */
const VAULT_PICK_SERVICES_LIMIT = 20;

/** One page of the vaults the person can use in one organization, oldest
 *  first. `cursor` null: the first page. */
export const vaultsPage = (
  organizationId: string,
  cursor: string | null,
): Promise<V2Page<Vault>> =>
  v2Page<Vault>(
    "/vaults",
    { limit: String(VAULT_PICK_LIMIT), cursor: cursor ?? undefined },
    inOrganization(organizationId),
  );

/** The first of a vault's services: what the agent will use there. */
export const services = (
  organizationId: string,
  vaultId: string,
): Promise<V2Page<Service>> =>
  v2Page<Service>(
    `/vaults/${encodeURIComponent(vaultId)}/services`,
    { limit: String(VAULT_PICK_SERVICES_LIMIT) },
    inOrganization(organizationId),
  );

/** The app catalogue as that organization sees it, for each app's mark. */
export const apps = async (organizationId: string): Promise<App[]> =>
  (await v2Page<App>("/apps", {}, inOrganization(organizationId))).data;

import { createEditionSlot } from "../edition-state";

/**
 * Creating and deleting an organization are free. What an edition may add:
 * its own rule for how many organizations a person may create, and the
 * clean-up an organization needs before it goes (for example ending what a
 * hosted plan bills for).
 *
 * Null without an edition implementation. Then the shared organization
 * service applies the operator's cap (at most one organization a person
 * owns) and has nothing to clean up.
 */
export interface OrganizationHooks {
  /** Throws a `ServiceError` when `userId` may not create another organization. */
  assertCanCreateOrganization(userId: string): Promise<void>;
  /**
   * Runs before an organization's content is deleted. Throws to refuse; any
   * error stops the deletion, so nothing is left half done.
   */
  beforeDeleteOrganization(params: {
    organizationId: string;
    userId: string;
  }): Promise<void>;
}

// Edition default: cloud injects its implementation through
// `ensureEditionDefaults()`, which keeps the services behind it out of client
// bundles.
const slot = createEditionSlot<OrganizationHooks | null>(
  "organizationHooks",
  null,
);

/** Package-internal: the edition-defaults injector. Not exported from the barrel. */
export const setDefaultOrganizationHooks = (h: OrganizationHooks) =>
  slot.setCloudDefault(h);

/** Package-internal: the self-host path, and test overrides. */
export const initOrganizationHooks = (h: OrganizationHooks | null) =>
  slot.init(h);

export const getOrganizationHooks = (): OrganizationHooks | null => slot.get();

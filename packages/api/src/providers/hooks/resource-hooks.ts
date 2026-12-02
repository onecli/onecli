import { createEditionSlot } from "../edition-state";

/** How many workspaces an organization may have, for the create button. */
export interface WorkspaceLimit {
  /** Workspaces counted against the limit. 0 when there is no limit. */
  current: number;
  /** `Infinity` when there is no limit. */
  limit: number;
  /** The organization's plan label. "enterprise" (the top tier) without one. */
  plan: string;
}

export interface ResourceHooks {
  beforeCreateAgent(organizationId: string, workspaceId: string): Promise<void>;
  beforeCreateSecret(organizationId: string): Promise<void>;
  /** Throws to refuse a new workspace. */
  beforeCreateWorkspace(organizationId: string): Promise<void>;
  workspaceLimit(organizationId: string): Promise<WorkspaceLimit>;
}

const noopResourceHooks: ResourceHooks = {
  beforeCreateAgent: async () => {},
  beforeCreateSecret: async () => {},
  beforeCreateWorkspace: async () => {},
  workspaceLimit: async () => ({
    current: 0,
    limit: Infinity,
    plan: "enterprise",
  }),
};

// Edition default: cloud enforces its limits before agent, secret and
// workspace creation, injected by `ensureEditionDefaults()`, which keeps the
// services behind them out of client bundles. Without it nothing is limited.
const slot = createEditionSlot<ResourceHooks>(
  "resourceHooks",
  noopResourceHooks,
);

/** Test seam — the uniform slot override (`null` resets to the edition default). */
export const initResourceHooks = (h: ResourceHooks | null) => slot.init(h);

/** Package-internal: the edition-defaults injector. Not exported from the barrel. */
export const setDefaultResourceHooks = (h: ResourceHooks) =>
  slot.setCloudDefault(h);

export const getResourceHooks = (): ResourceHooks => slot.get();
